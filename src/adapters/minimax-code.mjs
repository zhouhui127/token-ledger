import fs from 'node:fs';
import path from 'node:path';
import { HOME, exists } from '../core/paths.mjs';
import { readNewLines, safeJson, sha1 } from '../core/jsonl.mjs';
import { walkFiles, hasFileByExt } from '../core/fs-walk.mjs';
import { getMeta, setMeta } from '../core/db.mjs';
import { buildEvent } from './base.mjs';

export const id = 'minimax-code';
export const name = 'MiniMax Code';
export const channel = 'jsonl';

const META_KEY = 'minimax.schema';

function roots() {
  const list = [];
  for (const env of ['MINIMAX_DATA_DIR', 'MAVIS_DATA_DIR']) {
    if (process.env[env]) list.push(process.env[env]);
  }
  list.push(path.join(HOME, '.minimax'));
  if (process.env.LOCALAPPDATA) list.push(path.join(process.env.LOCALAPPDATA, 'MiniMax'));
  if (process.env.APPDATA) list.push(path.join(process.env.APPDATA, 'MiniMax'));
  return [...new Set(list)].filter(exists);
}

function sessionFiles() {
  return roots().flatMap((r) =>
    walkFiles(r, (_p, n) => n === 'messages.jsonl'),
  );
}

// 不同版本的 MiniMax 用量字段名不一致，按优先级探测，命中即锁定，避免每次重猜。
const CANDIDATES = [
  // 2026-11 实测形态（v2 sessions）：message.usage.input 系，Anthropic 语义（input 不含缓存）
  {
    input: 'message.usage.input',
    output: 'message.usage.output',
    cacheRead: 'message.usage.cacheRead',
    cacheWrite: 'message.usage.cacheWrite',
    total: 'message.usage.totalTokens',
    inputIncludesCache: false,
  },
  {
    input: 'usage.input',
    output: 'usage.output',
    cacheRead: 'usage.cacheRead',
    cacheWrite: 'usage.cacheWrite',
    total: 'usage.totalTokens',
    inputIncludesCache: false,
  },
  {
    input: 'usage.input_tokens',
    output: 'usage.output_tokens',
    cacheRead: 'usage.cache_read_input_tokens',
    cacheWrite: 'usage.cache_creation_input_tokens',
    total: 'usage.total_tokens',
  },
  {
    input: 'message.usage.input_tokens',
    output: 'message.usage.output_tokens',
    cacheRead: 'message.usage.cache_read_input_tokens',
    cacheWrite: 'message.usage.cache_creation_input_tokens',
    total: 'message.usage.total_tokens',
  },
  {
    input: 'usage.inputTokens',
    output: 'usage.outputTokens',
    cacheRead: 'usage.cacheReadTokens',
    cacheWrite: 'usage.cacheWriteTokens',
    total: 'usage.totalTokens',
  },
  {
    input: 'usage.prompt_tokens',
    output: 'usage.completion_tokens',
    cacheRead: 'usage.prompt_cache_hit_tokens',
    cacheWrite: 'usage.cache_creation_input_tokens',
    total: 'usage.total_tokens',
  },
  { input: 'tokens.input', output: 'tokens.output', cacheRead: null, cacheWrite: null, total: null },
];

function get(obj, dotted) {
  if (!dotted) return undefined;
  let cur = obj;
  for (const part of dotted.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function probeSchema(files) {
  for (const file of files) {
    let head = '';
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      head = buf.subarray(0, n).toString('utf8');
    } catch {
      continue;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    const lines = head.split('\n');
    lines.pop(); // 末尾可能是半行
    for (const line of lines) {
      if (!line.trim()) continue;
      const rec = safeJson(line);
      if (!rec) continue;
      for (const cand of CANDIDATES) {
        if (typeof get(rec, cand.input) === 'number') return cand;
      }
    }
  }
  return null;
}

function loadSchema(db) {
  const raw = getMeta(db, META_KEY);
  if (raw) {
    const parsed = safeJson(raw);
    if (parsed) return parsed;
  }
  const cand = probeSchema(sessionFiles());
  if (cand) setMeta(db, META_KEY, JSON.stringify(cand));
  return cand;
}

function sessionIdFromPath(file) {
  const m = path.normalize(file).match(/session_([^\\/]+)/g);
  if (!m) return null;
  const last = m[m.length - 1];
  return last.slice('session_'.length);
}

/**
 * 会话目录名里带会话开始时间（UTC）：.../sessions/YYYY/MM/DD/HH-mm-ss-mmm-session_xxx/
 * 部分 usage 记录本身没有 timestamp 字段 → 以前会落成 ts=0（1970-01-01），
 * 结果既匹配不到价格版本（未计价）、也从月度视图里整个消失。用目录时间兜底。
 */
export function tsFromSessionPath(file) {
  const m = String(file).match(/(\d{4})[\\/](\d{2})[\\/](\d{2})[\\/](\d{2})-(\d{2})-(\d{2})-(\d{3})/);
  if (!m) return undefined;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]);
}

/** 目录时间也解析不出来时，用文件 mtime 兜底 */
function tsFromFileMtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

const manifestCache = new Map();

function projectPathFor(file) {
  const dir = path.dirname(file);
  if (manifestCache.has(dir)) return manifestCache.get(dir);
  let result = null;
  const mf = path.join(dir, 'manifest.json');
  if (exists(mf)) {
    const manifest = safeJson(fs.readFileSync(mf, 'utf8'));
    if (manifest) {
      result =
        manifest.cwd ||
        manifest.workDir ||
        manifest.projectPath ||
        manifest.directory ||
        null;
    }
  }
  manifestCache.set(dir, result);
  return result;
}

export function detect() {
  const files = sessionFiles();
  return {
    found: files.length > 0,
    detail: files.length
      ? `${files.length} 个 messages.jsonl`
      : '未找到会话数据（已安装但尚无会话，或路径不同）',
    files,
  };
}

/** 轻量探测（v1.14.0）：只判有无数据，找到第一个就停 */
export function detectLite() {
  const found = roots().some((r) => hasFileByExt(r, 'messages.jsonl'));
  return {
    found,
    detail: found ? '已检测到会话数据' : '未找到会话数据（已安装但尚无会话，或路径不同）',
  };
}

export function sync({ cursor, db }) {
  const files = sessionFiles();
  if (!files.length) return { events: [], stats: { files: 0, schema: null } };

  const schema = loadSchema(db);
  if (!schema) {
    return { events: [], stats: { files: files.length, schema: null, note: 'schema 未识别' } };
  }

  const store = cursor.files;
  const events = [];
  let scanned = 0;

  for (const file of files) {
    const key = `${id}::${file}`;
    const { lines, nextOffset, missing } = readNewLines(file, store[key] || 0);
    if (missing) continue;
    const sessionId = sessionIdFromPath(file);
    const projectPath = projectPathFor(file);
    // 时间戳兜底：记录里没有就用会话目录名里的 UTC 时间，再不行用文件 mtime
    const fileTs = tsFromSessionPath(file) ?? tsFromFileMtime(file);

    for (const { text, start } of lines) {
      scanned++;
      if (!text.includes('usage') && !text.includes('tokens')) continue;
      const rec = safeJson(text);
      if (!rec) continue;

      const input = get(rec, schema.input);
      if (typeof input !== 'number') continue;

      const output = get(rec, schema.output) ?? 0;
      const cacheRead = get(rec, schema.cacheRead) ?? 0;
      const cacheWrite = get(rec, schema.cacheWrite) ?? 0;
      const total = get(rec, schema.total) ?? 0;

      const selfCost = Number(get(rec, 'message.usage.cost.total') ?? get(rec, 'usage.cost.total'));
      events.push(
        buildEvent({
          provider: id,
          dedupeKey: `${id}:${rec.message_id || rec.id || sha1(`${file}:${start}:${text}`)}`,
          ts: rec.timestamp ?? rec.time ?? rec.created_at ?? rec.message?.timestamp ?? fileTs,
          modelRaw: rec.routed_model || rec.model || rec.message?.model || '',
          // Anthropic 语义 input 不含缓存；OpenAI 语义（旧候选）才减
          inputFresh: schema.inputIncludesCache === false ? input : Math.max(0, input - cacheRead - cacheWrite),
          output,
          cacheRead,
          cacheWrite,
          totalTokens: total,
          selfCostUsd: Number.isFinite(selfCost) && selfCost > 0 ? selfCost : undefined,
          sessionId,
          projectPath,
          source: file,
        }),
      );
    }
    store[key] = nextOffset;
  }

  return { events, stats: { files: files.length, scanned, schema } };
}
