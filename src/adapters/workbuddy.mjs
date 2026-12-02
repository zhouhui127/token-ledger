import fs from 'node:fs';
import path from 'node:path';
import { HOME, exists } from '../core/paths.mjs';
import { readNewLines, safeJson, sha1 } from '../core/jsonl.mjs';
import { listByExt, hasFileByExt } from '../core/fs-walk.mjs';
import { openReadonlyCopy } from '../core/sqlite-copy.mjs';
import { buildEvent } from './base.mjs';

export const id = 'workbuddy';
export const name = 'WorkBuddy';
export const channel = 'jsonl';

function roots() {
  const list = [];
  if (process.env.WORKBUDDY_HOME) list.push(process.env.WORKBUDDY_HOME);
  if (process.env.WORKBUDDY_AI_HOME) list.push(process.env.WORKBUDDY_AI_HOME);
  list.push(path.join(HOME, '.workbuddy'), path.join(HOME, '.workbuddy-ai'));
  return [...new Set(list)].filter(exists);
}

function sessionFiles() {
  return roots().flatMap((r) => listByExt(path.join(r, 'projects'), '.jsonl'));
}

export function detect() {
  const files = sessionFiles();
  return {
    found: files.length > 0,
    detail: files.length ? `${files.length} 个会话日志` : '未找到 ~/.workbuddy/projects',
    files,
  };
}

/** 轻量探测（v1.14.0）：只判有无数据，找到第一个就停（82ms → 0.7ms） */
export function detectLite() {
  const found = roots().some((r) => hasFileByExt(path.join(r, 'projects'), '.jsonl'));
  return { found, detail: found ? '已检测到会话日志' : '未找到 ~/.workbuddy/projects' };
}

/**
 * 只认带 usage 的 function_call / assistant message。
 * message.usage 与 providerData.rawUsage 是同一份数据的两个副本，这里只读 message.usage，
 * 缺字段时用 rawUsage 补；input_tokens 含缓存，必须减去 cache read / write。
 */
export function sync({ cursor }) {
  const files = sessionFiles();
  const store = cursor.files;
  const events = [];
  let scanned = 0;

  for (const file of files) {
    const key = `${id}::${file}`;
    const { lines, nextOffset, missing } = readNewLines(file, store[key] || 0);
    if (missing) continue;

    for (const { text, start } of lines) {
      scanned++;
      const rec = safeJson(text);
      if (!rec) continue;
      if (rec.type !== 'function_call' && rec.type !== 'message') continue;
      if (rec.type === 'message' && rec.role !== 'assistant') continue;

      const usage = rec.message?.usage;
      const raw = rec.providerData?.rawUsage;
      if (!usage && !raw) continue;

      const inputTotal = usage?.input_tokens ?? raw?.prompt_tokens ?? 0;
      const cacheRead =
        usage?.cache_read_input_tokens ??
        raw?.prompt_cache_hit_tokens ??
        raw?.cache_read_input_tokens ??
        0;
      const cacheWrite =
        raw?.cache_creation_input_tokens ?? usage?.cache_creation_input_tokens ?? 0;
      const output = usage?.output_tokens ?? raw?.completion_tokens ?? 0;
      const totalTokens = usage?.total_tokens ?? raw?.total_tokens ?? 0;

      events.push(
        buildEvent({
          provider: id,
          dedupeKey: `${id}:${rec.id || rec.callId || sha1(`${file}:${start}:${text}`)}`,
          ts: rec.timestamp,
          modelRaw: rec.providerData?.model || rec.message?.model || rec.model || '',
          inputFresh: Math.max(
            0,
            Number(inputTotal) - Number(cacheRead) - Number(cacheWrite),
          ),
          output,
          cacheRead,
          cacheWrite,
          totalTokens,
          credit: typeof raw?.credit === 'number' ? raw.credit : null,
          sessionId: rec.sessionId,
          projectPath: rec.cwd,
          source: file,
        }),
      );
    }
    store[key] = nextOffset;
  }

  return { events, stats: { files: files.length, scanned } };
}

/** 用 workbuddy.db 的 session_usage.credit_json 做 credit 对账。 */
export function reconcile() {
  const dbPath = roots()
    .map((r) => path.join(r, 'workbuddy.db'))
    .find(exists);
  if (!dbPath) return null;

  const { db, close } = openReadonlyCopy(dbPath);
  try {
    const rows = db.prepare('SELECT credit_json FROM session_usage').all();
    let creditTotal = 0;
    for (const row of rows) {
      const map = safeJson(row.credit_json || '{}');
      if (!map) continue;
      for (const v of Object.values(map)) creditTotal += Number(v) || 0;
    }
    return { dbPath, sessions: rows.length, creditTotal };
  } finally {
    close();
  }
}
