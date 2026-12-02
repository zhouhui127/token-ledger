import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { HOME, exists } from '../core/paths.mjs';
import { safeJson } from '../core/jsonl.mjs';
import { buildEvent } from './base.mjs';

export const id = 'deepseek-harness';
export const name = 'DeepSeek Harness';
export const channel = 'jsonl.zstd(多帧追加)';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function roots() {
  const list = [];
  if (process.env.DSH_HOME) list.push(process.env.DSH_HOME);
  list.push(path.join(HOME, '.dsh'));
  return [...new Set(list)].filter(exists);
}

function sessionFiles() {
  const out = [];
  for (const r of roots()) {
    const dir = path.join(r, 'sessions');
    if (!exists(dir)) continue;
    for (const proj of fs.readdirSync(dir)) {
      const pdir = path.join(dir, proj);
      if (!fs.statSync(pdir).isDirectory()) continue;
      for (const sess of fs.readdirSync(pdir)) {
        const sdir = path.join(pdir, sess);
        if (!fs.statSync(sdir).isDirectory()) continue;
        const names = fs.readdirSync(sdir).filter((n) => /^session\.v\d+\.jsonl\.zstd$/.test(n));
        // v4 是 v3 的迁移副本：同目录共存时只读最高版本，避免同消息双计
        const best = names.sort((a, b) => Number(b.match(/v(\d+)/)[1]) - Number(a.match(/v(\d+)/)[1]))[0];
        if (best) out.push(path.join(sdir, best));
      }
    }
  }
  return out;
}

export function detect() {
  const files = sessionFiles();
  return {
    found: files.length > 0,
    detail: files.length ? `${files.length} 个会话归档` : '未找到 ~/.dsh/sessions',
    files,
  };
}

/** 轻量探测（v1.14.0）：只判有无会话归档，找到第一个就停 */
export function detectLite() {
  for (const r of roots()) {
    const dir = path.join(r, 'sessions');
    if (!exists(dir)) continue;
    let projs = [];
    try { projs = fs.readdirSync(dir); } catch { continue; }
    for (const proj of projs) {
      const pdir = path.join(dir, proj);
      let isDir = false;
      try { isDir = fs.statSync(pdir).isDirectory(); } catch { continue; }
      if (!isDir) continue;
      let sessions = [];
      try { sessions = fs.readdirSync(pdir); } catch { continue; }
      for (const sess of sessions) {
        const sdir = path.join(pdir, sess);
        let isSdir = false;
        try { isSdir = fs.statSync(sdir).isDirectory(); } catch { continue; }
        if (!isSdir) continue;
        let names = [];
        try { names = fs.readdirSync(sdir); } catch { continue; }
        if (names.some((n) => /^session\.v\d+\.jsonl\.zstd$/.test(n))) {
          return { found: true, detail: '已检测到会话归档' };
        }
      }
    }
  }
  return { found: false, detail: '未找到 ~/.dsh/sessions' };
}

function projectPathFor(file) {
  const wf = path.join(path.dirname(file), 'workspace.json');
  const w = safeJson(fs.readFileSync(wf, 'utf8').toString());
  if (w) return w.cwd || w.projectPath || w.directory || null;
  return null;
}

/**
 * 多帧 zstd 追加写：每帧一条/多条 JSONL。增量按压缩字节偏移推进，
 * 尾部不完整帧留到下次（offset 停在最后完整帧边界）。
 * 口径实测：Anthropic 语义 total = input + output + cacheRead（input 不含缓存）；v3 无 cacheWrite 字段。
 */
export function sync({ cursor }) {
  const files = sessionFiles();
  const store = cursor.files;
  const events = [];
  const seen = new Set();
  const stats = { files: files.length, scanned: 0, frames: 0, missing: 0, duplicated: 0 };

  for (const file of files) {
    const key = `${id}::${file}`;
    let size;
    try {
      size = fs.statSync(file).size;
    } catch {
      stats.missing++;
      continue;
    }
    const offset = store[key] || 0;
    if (size <= offset) {
      if (size < offset) store[key] = 0; // 截断重置
      continue;
    }
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - offset);
    try {
      fs.readSync(fd, buf, 0, buf.length, offset);
    } finally {
      fs.closeSync(fd);
    }

    const starts = [];
    let pos = 0;
    while ((pos = buf.indexOf(MAGIC, pos)) !== -1) {
      starts.push(pos);
      pos += 4;
    }
    if (!starts.length) continue;

    const sessionId = path.basename(path.dirname(file));
    let projectPath = null;
    try {
      projectPath = projectPathFor(file);
    } catch {
      projectPath = null;
    }

    let nextOffset = offset + starts[0];
    for (let i = 0; i < starts.length; i++) {
      const end = i + 1 < starts.length ? starts[i + 1] : buf.length;
      const chunk = buf.subarray(starts[i], end);
      let txt;
      try {
        txt = zlib.zstdDecompressSync(chunk).toString('utf8');
      } catch {
        break; // 尾部不完整帧：下次再读
      }
      nextOffset = offset + end;
      stats.frames++;
      for (const line of txt.split('\n')) {
        if (!line.trim()) continue;
        stats.scanned++;
        const rec = safeJson(line);
        if (!rec || rec.type !== 'assistant/message') continue;
        const u = rec.data?.usage;
        if (!u) continue;
        const inputFresh = Number(u.inputTokens) || 0;
        const output = Number(u.outputTokens) || 0;
        const cacheRead = Number(u.cacheReadTokens) || 0;
        const cacheWrite = Number(u.cacheWriteTokens) || 0;
        if (!inputFresh && !output && !cacheRead && !cacheWrite) continue;
        const msgId = rec.data?.message?.id;
        if (!msgId) continue;
        const ts = Number(rec.time) || 0;
        if (!ts) continue;
        const dedupeKey = `${id}:${sessionId}:${msgId}`;
        if (seen.has(dedupeKey)) {
          stats.duplicated++;
          continue;
        }
        seen.add(dedupeKey);
        events.push(
          buildEvent({
            provider: id,
            dedupeKey,
            ts,
            modelRaw: rec.data?.message?.source?.model || '',
            inputFresh,
            output,
            cacheRead,
            cacheWrite,
            totalTokens: Number(u.totalTokens) || inputFresh + output + cacheRead + cacheWrite,
            sessionId,
            projectPath,
            source: file,
          }),
        );
      }
    }
    store[key] = nextOffset;
  }

  return { events, stats };
}