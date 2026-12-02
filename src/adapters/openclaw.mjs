import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { HOME, exists } from '../core/paths.mjs';
import { readNewLines, safeJson } from '../core/jsonl.mjs';
import { buildEvent } from './base.mjs';

export const id = 'openclaw';
export const name = 'OpenClaw';
export const channel = 'jsonl+zst';

function roots() {
  const list = [];
  if (process.env.OPENCLAW_HOME) list.push(process.env.OPENCLAW_HOME);
  list.push(path.join(HOME, '.openclaw'));
  return [...new Set(list)].filter(exists);
}

/**
 * 会话文件三形态：
 *  - <uuid>.jsonl               活会话（增量读）
 *  - <uuid>.jsonl.deleted.*     删除归档（明文，不可变，读一次）
 *  - <uuid>.jsonl.deleted.*.zst 压缩归档（不可变，解压读一次）
 * trajectory.jsonl 只有 fallback 事件、无 usage，不读。
 * 归档会被定期清理：missing 计数上报，提示漏采风险。
 */
function sessionFiles() {
  const out = [];
  for (const r of roots()) {
    const agentsDir = path.join(r, 'agents');
    if (!exists(agentsDir)) continue;
    for (const agent of fs.readdirSync(agentsDir)) {
      const dir = path.join(agentsDir, agent, 'sessions');
      if (!exists(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (name.endsWith('.trajectory.jsonl') || name.endsWith('.trajectory-path.json')) continue;
        if (name.endsWith('.jsonl') || name.includes('.jsonl.deleted.')) {
          out.push(path.join(dir, name));
        }
      }
    }
  }
  return out;
}

export function detect() {
  const files = sessionFiles();
  return {
    found: files.length > 0,
    detail: files.length ? `${files.length} 个会话文件（含归档）` : '未找到 ~/.openclaw/agents/*/sessions',
    files,
  };
}

/** 轻量探测（v1.14.0）：只判有无会话文件，找到第一个就停 */
export function detectLite() {
  for (const r of roots()) {
    const agentsDir = path.join(r, 'agents');
    if (!exists(agentsDir)) continue;
    let agents = [];
    try { agents = fs.readdirSync(agentsDir); } catch { continue; }
    for (const agent of agents) {
      const dir = path.join(agentsDir, agent, 'sessions');
      if (!exists(dir)) continue;
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const name of names) {
        if (name.endsWith('.trajectory.jsonl') || name.endsWith('.trajectory-path.json')) continue;
        if (name.endsWith('.jsonl') || name.includes('.jsonl.deleted.')) {
          return { found: true, detail: '已检测到会话文件' };
        }
      }
    }
  }
  return { found: false, detail: '未找到 ~/.openclaw/agents/*/sessions' };
}

function parseLines(lines, file, events, stats) {
  const sessionId = path.basename(file).split('.jsonl')[0];
  for (const { text } of lines) {
    stats.scanned++;
    if (!text.includes('"usage"')) continue;
    const rec = safeJson(text);
    if (!rec || rec.type !== 'message') continue;
    const msg = rec.message;
    if (!msg || msg.role !== 'assistant') continue;
    const u = msg.usage;
    if (!u) continue;

    // Anthropic 语义：input 不含缓存（实测 total = input+output+cacheRead+cacheWrite）
    const inputFresh = Number(u.input) || 0;
    const output = Number(u.output) || 0;
    const cacheRead = Number(u.cacheRead) || 0;
    const cacheWrite = Number(u.cacheWrite) || 0;
    if (!inputFresh && !output && !cacheRead && !cacheWrite) {
      stats.synthetic++;
      continue;
    }

    const dedupeKey = `${id}:${sessionId}:${msg.responseId || rec.id}`;
    const ts = Date.parse(rec.timestamp) || Number(msg.timestamp) || 0;
    if (!Number.isFinite(ts) || ts <= 0) continue;

    const selfCost = Number(u.cost?.total);
    events.push(
      buildEvent({
        provider: id,
        dedupeKey,
        ts,
        modelRaw: msg.model || '',
        inputFresh,
        output,
        cacheRead,
        cacheWrite,
        totalTokens: Number(u.totalTokens) || inputFresh + output + cacheRead + cacheWrite,
        selfCostUsd: Number.isFinite(selfCost) && selfCost > 0 ? selfCost : undefined,
        sessionId,
        projectPath: null,
        source: file,
      }),
    );
  }
}

export function sync({ cursor }) {
  const files = sessionFiles();
  const store = cursor.files;
  const events = [];
  const stats = { files: files.length, scanned: 0, synthetic: 0, missing: 0, zst: 0 };

  for (const file of files) {
    const key = `${id}::${file}`;
    let size;
    try {
      size = fs.statSync(file).size;
    } catch {
      stats.missing++; // 归档又被清理了：已入库数据不受影响，但提示漏采
      continue;
    }

    if (file.endsWith('.zst')) {
      if (store[key] === size) continue; // 不可变归档，处理过就跳过
      try {
        const buf = zlib.zstdDecompressSync(fs.readFileSync(file));
        const lines = buf
          .toString('utf8')
          .split('\n')
          .filter((l) => l.trim())
          .map((text) => ({ text }));
        parseLines(lines, file, events, stats);
        stats.zst++;
        store[key] = size;
      } catch {
        stats.missing++;
      }
      continue;
    }

    const { lines, nextOffset, missing } = readNewLines(file, store[key] || 0);
    if (missing) {
      stats.missing++;
      continue;
    }
    parseLines(lines, file, events, stats);
    store[key] = nextOffset;
  }

  return { events, stats };
}