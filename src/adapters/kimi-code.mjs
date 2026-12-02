import fs from 'node:fs';
import path from 'node:path';
import { HOME, exists } from '../core/paths.mjs';
import { readNewLines, safeJson, sha1 } from '../core/jsonl.mjs';
import { listByExt, hasFileByExt } from '../core/fs-walk.mjs';
import { buildEvent } from './base.mjs';

export const id = 'kimi-code';
export const name = 'Kimi Code';
export const channel = 'jsonl';

function roots() {
  const list = [];
  if (process.env.KIMI_CODE_HOME) list.push(process.env.KIMI_CODE_HOME);
  if (process.env.KIMI_HOME) list.push(process.env.KIMI_HOME);
  list.push(path.join(HOME, '.kimi-code'), path.join(HOME, '.kimi'));
  return [...new Set(list)].filter(exists);
}

function sessionFiles() {
  return roots().flatMap((r) => listByExt(path.join(r, 'sessions'), 'wire.jsonl'));
}

function loadWorkDirs() {
  const map = new Map();
  for (const root of roots()) {
    const p = path.join(root, 'session_index.jsonl');
    if (!exists(p)) continue;
    for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const rec = safeJson(line);
      if (rec?.sessionId) map.set(rec.sessionId, rec.workDir || '');
    }
  }
  return map;
}

function sessionIdFromPath(file) {
  const m = path.normalize(file).match(/session_([0-9a-zA-Z-]+)/);
  return m ? `session_${m[1]}` : null;
}

export function detect() {
  const files = sessionFiles();
  return {
    found: files.length > 0,
    detail: files.length ? `${files.length} 个 wire.jsonl` : '未找到 ~/.kimi-code/sessions',
    files,
  };
}

/** 轻量探测（v1.14.0）：只判有无数据，找到第一个就停 */
export function detectLite() {
  const found = roots().some((r) => hasFileByExt(path.join(r, 'sessions'), 'wire.jsonl'));
  return { found, detail: found ? '已检测到会话日志' : '未找到 ~/.kimi-code/sessions' };
}

/**
 * 只取 type === "usage.record"。文件里 context.append_loop_event 也带 usage 字段，
 * 语义不同，不过滤会重复计数。记录无原生 id，用 文件+偏移 做幂等键。
 */
export function sync({ cursor }) {
  const files = sessionFiles();
  const workDirs = loadWorkDirs();
  const store = cursor.files;
  const events = [];
  const scope = { turn: 0, session: 0, other: 0 };
  let scanned = 0;

  for (const file of files) {
    const key = `${id}::${file}`;
    const { lines, nextOffset, missing } = readNewLines(file, store[key] || 0);
    if (missing) continue;
    const sessionId = sessionIdFromPath(file);
    const projectPath = sessionId ? workDirs.get(sessionId) || null : null;

    for (const { text, start } of lines) {
      scanned++;
      if (!text.includes('usage.record')) continue;
      const rec = safeJson(text);
      if (!rec || rec.type !== 'usage.record') continue;

      const u = rec.usage || {};
      const inputFresh = u.inputOther ?? 0;
      const output = u.output ?? 0;
      const cacheRead = u.inputCacheRead ?? 0;
      const cacheWrite = u.inputCacheCreation ?? 0;

      if (rec.usageScope === 'turn') scope.turn++;
      else if (rec.usageScope === 'session') scope.session++;
      else scope.other++;

      events.push(
        buildEvent({
          provider: id,
          dedupeKey: `${id}:${sha1(`${file}:${start}:${text}`)}`,
          ts: rec.time,
          modelRaw: rec.model || '',
          inputFresh,
          output,
          cacheRead,
          cacheWrite,
          totalTokens: inputFresh + output + cacheRead + cacheWrite,
          sessionId,
          projectPath,
          source: file,
        }),
      );
    }
    store[key] = nextOffset;
  }

  return { events, stats: { files: files.length, scanned, scope } };
}
