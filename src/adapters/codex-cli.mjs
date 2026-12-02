import path from 'node:path';
import { HOME, exists } from '../core/paths.mjs';
import { readNewLines, safeJson, sha1 } from '../core/jsonl.mjs';
import { listByExt, hasFileByExt } from '../core/fs-walk.mjs';
import { buildEvent } from './base.mjs';

export const id = 'codex-cli';
export const name = 'Codex CLI';
export const channel = 'jsonl';

function roots() {
  const list = [];
  if (process.env.CODEX_HOME) list.push(process.env.CODEX_HOME);
  list.push(path.join(HOME, '.codex'));
  return [...new Set(list)].filter(exists);
}

function sessionFiles() {
  return roots().flatMap((r) => listByExt(path.join(r, 'sessions'), '.jsonl'));
}

export function detect() {
  const files = sessionFiles();
  return {
    found: files.length > 0,
    detail: files.length ? `${files.length} 个 rollout 日志` : '未找到 ~/.codex/sessions',
    files,
  };
}

/** 轻量探测（v1.14.0）：只判有无数据，找到第一个就停 */
export function detectLite() {
  const found = roots().some((r) => hasFileByExt(path.join(r, 'sessions'), '.jsonl'));
  return { found, detail: found ? '已检测到会话日志' : '未找到 ~/.codex/sessions' };
}

function sessionIdFromPath(file) {
  const m = path.basename(file).match(/rollout-.*-([0-9a-f-]{36})\.jsonl$/i);
  return m ? m[1] : path.basename(file, '.jsonl');
}

/**
 * token_count 事件带 last_token_usage（本轮增量），直接采用，避免对 total_token_usage
 * 做差；input_tokens 含 cached_input_tokens，需要相减得到新输入。
 * 事件本身不带 model / cwd，从同文件的 turn_context 跟踪，并把最近值存进游标，
 * 这样增量读取时模型信息不会丢。
 */
export function sync({ cursor }) {
  const files = sessionFiles();
  const store = cursor.files;
  const events = [];
  let scanned = 0;

  for (const file of files) {
    const key = `${id}::${file}`;
    const prev = store[key];
    const offset = typeof prev === 'number' ? prev : Number(prev?.offset) || 0;
    let model = (prev && typeof prev === 'object' && prev.model) || null;
    let cwd = (prev && typeof prev === 'object' && prev.cwd) || null;

    const { lines, nextOffset, missing } = readNewLines(file, offset);
    if (missing) continue;
    const sessionId = sessionIdFromPath(file);

    for (const { text } of lines) {
      scanned++;
      if (!text.includes('token_count') && !text.includes('turn_context')) continue;
      const rec = safeJson(text);
      if (!rec) continue;

      if (rec.type === 'turn_context') {
        model = rec.payload?.model || model;
        cwd = rec.payload?.cwd || cwd;
        continue;
      }
      if (rec.type !== 'event_msg' || rec.payload?.type !== 'token_count') continue;

      const u = rec.payload?.info?.last_token_usage;
      if (!u) continue;

      const inputTotal = Number(u.input_tokens) || 0;
      const cacheRead = Number(u.cached_input_tokens) || 0;
      const cacheWrite = Number(u.cache_write_input_tokens) || 0;
      const output = Number(u.output_tokens) || 0;
      if (!inputTotal && !output && !cacheRead && !cacheWrite) continue;

      const ts = Date.parse(rec.timestamp);
      if (!Number.isFinite(ts)) continue;

      events.push(
        buildEvent({
          provider: id,
          dedupeKey: `${id}:${file}:${rec.ordinal ?? sha1(text)}`,
          ts,
          modelRaw: model || '',
          inputFresh: Math.max(0, inputTotal - cacheRead),
          output,
          cacheRead,
          cacheWrite,
          totalTokens: Number(u.total_tokens) || inputTotal + output,
          sessionId,
          projectPath: cwd,
          source: file,
        }),
      );
    }

    store[key] = { offset: nextOffset, model, cwd };
  }

  return { events, stats: { files: files.length, scanned } };
}
