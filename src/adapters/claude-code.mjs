import path from 'node:path';
import { HOME, exists } from '../core/paths.mjs';
import { readNewLines, safeJson } from '../core/jsonl.mjs';
import { listByExt, hasFileByExt } from '../core/fs-walk.mjs';
import { buildEvent } from './base.mjs';

export const id = 'claude-code';
export const name = 'Claude Code';
export const channel = 'jsonl';

function roots() {
  const list = [];
  if (process.env.CLAUDE_CONFIG_DIR) list.push(process.env.CLAUDE_CONFIG_DIR);
  list.push(path.join(HOME, '.claude'));
  return [...new Set(list)].filter(exists);
}

function sessionFiles() {
  return roots().flatMap((r) => listByExt(path.join(r, 'projects'), '.jsonl'));
}

export function detect() {
  const files = sessionFiles();
  return {
    found: files.length > 0,
    detail: files.length ? `${files.length} 个会话日志` : '未找到 ~/.claude/projects',
    files,
  };
}

/** 轻量探测（v1.14.0）：只判有无数据，找到第一个就停 */
export function detectLite() {
  const found = roots().some((r) => hasFileByExt(path.join(r, 'projects'), '.jsonl'));
  return { found, detail: found ? '已检测到会话日志' : '未找到 ~/.claude/projects' };
}

/**
 * 一条 API 响应在 JSONL 里会按 content block 写成多行，每行都带同一份
 * message.usage，因此幂等键必须用 sessionId + message.id，用行 uuid 会成倍多计。
 * Anthropic 的 input_tokens 本身不含缓存，不需要再减 cache_read / cache_creation。
 */
export function sync({ cursor }) {
  const files = sessionFiles();
  const store = cursor.files;
  const events = [];
  const seen = new Set();
  let scanned = 0;
  let duplicated = 0;
  let synthetic = 0;

  for (const file of files) {
    const key = `${id}::${file}`;
    const { lines, nextOffset, missing } = readNewLines(file, store[key] || 0);
    if (missing) continue;

    for (const { text } of lines) {
      scanned++;
      if (!text.includes('"usage"')) continue;
      const rec = safeJson(text);
      if (!rec || rec.type !== 'assistant') continue;

      const u = rec.message?.usage;
      if (!u) continue;

      const inputFresh = Number(u.input_tokens) || 0;
      const output = Number(u.output_tokens) || 0;
      const cacheRead = Number(u.cache_read_input_tokens) || 0;
      const cacheWrite = Number(u.cache_creation_input_tokens) || 0;
      if (!inputFresh && !output && !cacheRead && !cacheWrite) {
        synthetic++;
        continue;
      }

      const msgId = rec.message?.id;
      if (!msgId) continue;
      const sessionId = rec.sessionId || path.basename(file, '.jsonl');
      const dedupeKey = `${id}:${sessionId}:${msgId}`;
      if (seen.has(dedupeKey)) {
        duplicated++;
        continue;
      }
      seen.add(dedupeKey);

      const ts = Date.parse(rec.timestamp);
      if (!Number.isFinite(ts)) continue;

      events.push(
        buildEvent({
          provider: id,
          dedupeKey,
          ts,
          modelRaw: rec.message?.model || '',
          inputFresh,
          output,
          cacheRead,
          cacheWrite,
          thinking: Number(u.output_tokens_details?.thinking_tokens) || 0,
          totalTokens: inputFresh + output + cacheRead + cacheWrite,
          sessionId,
          projectPath: rec.cwd || null,
          source: file,
        }),
      );
    }
    store[key] = nextOffset;
  }

  return { events, stats: { files: files.length, scanned, duplicated, synthetic } };
}
