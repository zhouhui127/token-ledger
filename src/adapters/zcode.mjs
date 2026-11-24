import path from 'node:path';
import { HOME, exists } from '../core/paths.mjs';
import { openReadonlyCopy } from '../core/sqlite-copy.mjs';
import { buildEvent } from './base.mjs';

export const id = 'zcode';
export const name = 'ZCode';
export const channel = 'sqlite';

function dbPath() {
  const list = [];
  if (process.env.ZCODE_HOME) list.push(path.join(process.env.ZCODE_HOME, 'cli', 'db', 'db.sqlite'));
  list.push(path.join(HOME, '.zcode', 'cli', 'db', 'db.sqlite'));
  return [...new Set(list)].find(exists) || null;
}

export function detect() {
  const p = dbPath();
  return {
    found: Boolean(p),
    detail: p || '未找到 ~/.zcode/cli/db/db.sqlite',
    dbPath: p,
  };
}

function selectRows(db, watermark) {
  const base = `
    SELECT m.id, m.session_id, m.model_id,
           m.input_tokens, m.output_tokens,
           m.cache_creation_input_tokens, m.cache_read_input_tokens,
           m.started_at, m.completed_at, s.directory AS directory
    FROM model_usage m
    LEFT JOIN session s ON s.id = m.session_id
    WHERE COALESCE(m.completed_at, m.started_at) > ?
    ORDER BY COALESCE(m.completed_at, m.started_at) ASC`;
  try {
    return db.prepare(base).all(watermark);
  } catch {
    // 不同版本的 session 表可能不存在或列名不同，退化为只查 model_usage
    return db.prepare(`
      SELECT id, session_id, model_id, input_tokens, output_tokens,
             cache_creation_input_tokens, cache_read_input_tokens,
             started_at, completed_at, NULL AS directory
      FROM model_usage
      WHERE COALESCE(completed_at, started_at) > ?
      ORDER BY COALESCE(completed_at, started_at) ASC
    `).all(watermark);
  }
}

/**
 * input_tokens 为 OpenAI 风格总输入（含缓存），必须减去 cache read / write。
 * 游标用 completed_at 水位线并回退 1 分钟做重叠，靠主键幂等兜底。
 */
export function sync({ cursor }) {
  const p = dbPath();
  if (!p) return { events: [], stats: { rows: 0 } };

  const state = cursor.sqlite;
  const prev = state[id] || {};
  const watermark = Number(prev.watermark) || 0;
  const queryFrom = Math.max(0, watermark - 60_000);

  const { db, close } = openReadonlyCopy(p);
  const events = [];
  let maxTs = watermark;
  try {
    for (const row of selectRows(db, queryFrom)) {
      const ts = row.completed_at ?? row.started_at;
      if (Number(ts) > maxTs) maxTs = Number(ts);
      const cacheRead = row.cache_read_input_tokens ?? 0;
      const cacheWrite = row.cache_creation_input_tokens ?? 0;
      const inputTotal = row.input_tokens ?? 0;
      const output = row.output_tokens ?? 0;

      events.push(
        buildEvent({
          provider: id,
          dedupeKey: `${id}:${row.id}`,
          ts,
          modelRaw: row.model_id || '',
          inputFresh: Math.max(0, inputTotal - cacheRead - cacheWrite),
          output,
          cacheRead,
          cacheWrite,
          totalTokens: inputTotal + output,
          sessionId: row.session_id,
          projectPath: row.directory || null,
          source: p,
        }),
      );
    }
  } finally {
    close();
  }

  state[id] = { watermark: maxTs };
  return { events, stats: { rows: events.length, watermark: maxTs } };
}
