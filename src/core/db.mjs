import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, DB_PATH } from './paths.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS usage_event (
  dedupe_key     TEXT PRIMARY KEY,
  provider       TEXT NOT NULL,
  ts             INTEGER NOT NULL,
  day            TEXT NOT NULL,
  model          TEXT NOT NULL,
  model_raw      TEXT,
  input_fresh    INTEGER NOT NULL DEFAULT 0,
  output         INTEGER NOT NULL DEFAULT 0,
  cache_read     INTEGER NOT NULL DEFAULT 0,
  cache_write    INTEGER NOT NULL DEFAULT 0,
  total_tokens   INTEGER NOT NULL DEFAULT 0,
  credit         REAL,
  cost_usd       REAL,
  cost_estimated INTEGER NOT NULL DEFAULT 1,
  session_id     TEXT,
  project_path   TEXT,
  source         TEXT,
  ingested_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_day ON usage_event(day);
CREATE INDEX IF NOT EXISTS idx_usage_provider_day ON usage_event(provider, day);
CREATE INDEX IF NOT EXISTS idx_usage_model_day ON usage_event(model, day);
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS import_batch (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  file_name     TEXT,
  provider      TEXT,
  rows_parsed   INTEGER NOT NULL DEFAULT 0,
  rows_skipped  INTEGER NOT NULL DEFAULT 0,
  rows_inserted INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);
`;

let cached = null;

function migrate(db) {
  const cols = db.prepare('PRAGMA table_info(usage_event)').all().map((c) => c.name);
  if (!cols.includes('batch_id')) {
    db.exec('ALTER TABLE usage_event ADD COLUMN batch_id INTEGER');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_usage_batch ON usage_event(batch_id)');
  // v3：原币费用双列 + 价格溯源。cost_usd / cost_cny 按价格表币种恰好一列有值。
  if (!cols.includes('cost_cny')) {
    db.exec('ALTER TABLE usage_event ADD COLUMN cost_cny REAL');
  }
  if (!cols.includes('price_id')) {
    db.exec('ALTER TABLE usage_event ADD COLUMN price_id TEXT');
  }
  if (!cols.includes('price_confidence')) {
    db.exec('ALTER TABLE usage_event ADD COLUMN price_confidence TEXT');
  }
  if (!cols.includes('thinking')) {
    db.exec('ALTER TABLE usage_event ADD COLUMN thinking INTEGER NOT NULL DEFAULT 0');
  }
  // v1.15.0：eventsPage 按 ts DESC 排序但无索引 → 每次全表排序（offset=0 也要 300ms）。
  // 加 ts 索引后 OFFSET 深翻页也只要 1.6ms（SQLite 走索引反向遍历，不需要排序）。
  // 复合索引 (provider/model/day, ts) 让筛选+排序也走索引（338ms → 0.4ms）。
  db.exec('CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_event(ts DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_usage_provider_ts ON usage_event(provider, ts DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_usage_model_ts ON usage_event(model, ts DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_usage_day_ts ON usage_event(day, ts DESC)');
  const version = Number(getMeta(db, 'schema_version') || 0);
  if (version < 4) setMeta(db, 'schema_version', '4');
}

export function closeDb() {
  if (cached) {
    try {
      cached.close();
    } catch {
      // 已关闭
    }
    cached = null;
  }
}

export function openDb() {
  if (cached) return cached;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  cached = db;
  return db;
}

const INSERT_SQL = `
INSERT OR IGNORE INTO usage_event (
  dedupe_key, provider, ts, day, model, model_raw,
  input_fresh, output, cache_read, cache_write, total_tokens,
  credit, cost_usd, cost_cny, cost_estimated, price_id, price_confidence, thinking,
  session_id, project_path, source, batch_id, ingested_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export function insertEvents(db, events, batchId = null) {
  if (!events.length) return 0;
  const stmt = db.prepare(INSERT_SQL);
  const now = Date.now();
  let inserted = 0;
  db.exec('BEGIN');
  try {
    for (const e of events) {
      const r = stmt.run(
        e.dedupeKey, e.provider, e.ts, e.day, e.model, e.modelRaw,
        e.inputFresh, e.output, e.cacheRead, e.cacheWrite, e.totalTokens,
        e.credit, e.costUsd, e.costCny ?? null, e.costEstimated,
        e.priceId ?? null, e.priceConfidence ?? null, e.thinking ?? 0,
        e.sessionId, e.projectPath, e.source,
        batchId, now,
      );
      inserted += Number(r.changes) || 0;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return inserted;
}

export function createImportBatch(db, { fileName, provider, parsed, skipped }) {
  const r = db.prepare(`
    INSERT INTO import_batch (file_name, provider, rows_parsed, rows_skipped, rows_inserted, created_at)
    VALUES (?, ?, ?, ?, 0, ?)
  `).run(fileName || null, provider || null, parsed || 0, skipped || 0, Date.now());
  return Number(r.lastInsertRowid);
}

export function finishImportBatch(db, id, inserted) {
  db.prepare('UPDATE import_batch SET rows_inserted = ? WHERE id = ?').run(inserted, id);
}

export function listImportBatches(db, limit = 12) {
  return db.prepare('SELECT * FROM import_batch ORDER BY id DESC LIMIT ?').all(limit);
}

export function undoImportBatch(db, id) {
  const batch = db.prepare('SELECT * FROM import_batch WHERE id = ?').get(id);
  if (!batch) return null;
  const r = db.prepare('DELETE FROM usage_event WHERE batch_id = ?').run(id);
  db.prepare('DELETE FROM import_batch WHERE id = ?').run(id);
  return { batch, deleted: Number(r.changes) || 0 };
}

export function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

export function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

export function providerTotals(db) {
  return db.prepare(`
    SELECT provider,
           COUNT(*) AS events,
           SUM(total_tokens) AS tokens,
           SUM(credit) AS credit,
           SUM(COALESCE(cost_usd, 0)) AS cost_usd,
           SUM(COALESCE(cost_cny, 0)) AS cost_cny
    FROM usage_event
    GROUP BY provider
    ORDER BY provider
  `).all();
}

export function dayTotals(db, like) {
  return db.prepare(`
    SELECT day,
           COUNT(*) AS events,
           SUM(input_fresh) AS input_fresh,
           SUM(output) AS output,
           SUM(cache_read) AS cache_read,
           SUM(cache_write) AS cache_write,
           SUM(total_tokens) AS tokens,
           SUM(COALESCE(credit, 0)) AS credit,
           SUM(COALESCE(cost_usd, 0)) AS cost_usd,
           SUM(COALESCE(cost_cny, 0)) AS cost_cny
    FROM usage_event
    WHERE day LIKE ?
    GROUP BY day
    ORDER BY day
  `).all(like);
}

export function providerDayTotals(db, like) {
  return db.prepare(`
    SELECT provider,
           COUNT(*) AS events,
           SUM(input_fresh) AS input_fresh,
           SUM(output) AS output,
           SUM(cache_read) AS cache_read,
           SUM(cache_write) AS cache_write,
           SUM(total_tokens) AS tokens,
           SUM(COALESCE(credit, 0)) AS credit,
           SUM(COALESCE(cost_usd, 0)) AS cost_usd,
           SUM(COALESCE(cost_cny, 0)) AS cost_cny
    FROM usage_event
    WHERE day LIKE ?
    GROUP BY provider
    ORDER BY tokens DESC
  `).all(like);
}

export function modelTotals(db, like, limit = 15) {
  return db.prepare(`
    SELECT model,
           provider,
           COUNT(*) AS events,
           SUM(total_tokens) AS tokens,
           SUM(COALESCE(cost_usd, 0)) AS cost_usd,
           SUM(COALESCE(cost_cny, 0)) AS cost_cny,
           SUM(COALESCE(credit, 0)) AS credit,
           SUM(CASE WHEN cost_usd IS NULL AND cost_cny IS NULL AND credit IS NULL AND COALESCE(price_confidence,'') <> 'covered' THEN 1 ELSE 0 END) AS unpriced
    FROM usage_event
    WHERE day LIKE ?
    GROUP BY model, provider
    ORDER BY tokens DESC
    LIMIT ?
  `).all(like, limit);
}

export function listMonths(db) {
  return db.prepare(`
    SELECT substr(day, 1, 7) AS month,
           COUNT(*) AS events,
           SUM(total_tokens) AS tokens
    FROM usage_event
    GROUP BY month
    ORDER BY month DESC
  `).all();
}

export function monthTotals(db, like) {
  return db.prepare(`
    SELECT COUNT(*) AS events,
           COALESCE(SUM(input_fresh), 0) AS input_fresh,
           COALESCE(SUM(output), 0) AS output,
           COALESCE(SUM(cache_read), 0) AS cache_read,
           COALESCE(SUM(cache_write), 0) AS cache_write,
           COALESCE(SUM(total_tokens), 0) AS tokens,
           COALESCE(SUM(credit), 0) AS credit,
           COALESCE(SUM(cost_usd), 0) AS cost_usd,
           COALESCE(SUM(cost_cny), 0) AS cost_cny,
           COUNT(DISTINCT day) AS active_days,
           COUNT(DISTINCT session_id) AS sessions,
           COUNT(DISTINCT model) AS models
    FROM usage_event
    WHERE day LIKE ?
  `).get(like);
}

export function providerDaySeries(db, like) {
  return db.prepare(`
    SELECT day, provider,
           COUNT(*) AS events,
           SUM(total_tokens) AS tokens,
           SUM(input_fresh) AS input_fresh,
           SUM(output) AS output,
           SUM(cache_read) AS cache_read,
           SUM(cache_write) AS cache_write,
           COALESCE(SUM(credit), 0) AS credit
    FROM usage_event
    WHERE day LIKE ?
    GROUP BY day, provider
    ORDER BY day
  `).all(like);
}

export function hourTotals(db, like) {
  return db.prepare(`
    SELECT provider,
           CAST(strftime('%w', day) AS INTEGER) AS weekday,
           CAST(strftime('%H', ts / 1000, 'unixepoch', 'localtime') AS INTEGER) AS hour,
           COUNT(*) AS events,
           SUM(total_tokens) AS tokens
    FROM usage_event
    WHERE day LIKE ?
    GROUP BY provider, weekday, hour
  `).all(like);
}

/**
 * 24 小时消耗（v1.10.0）：按小时 × provider × 费用精确度分组，
 * token 四分与费用两分都带出来 → 前端既能按 token 类型堆叠、也能切费用模式。
 * like 支持 'YYYY-MM%'（整月/区间按天 LIKE）或 'YYYY-MM-DD'（单日）。
 */
export function hourSeries(db, like) {
  return db.prepare(`
    SELECT CAST(strftime('%H', ts / 1000, 'unixepoch', 'localtime') AS INTEGER) AS hour,
           provider,
           cost_estimated,
           COUNT(*) AS events,
           COALESCE(SUM(input_fresh),0) AS input_fresh,
           COALESCE(SUM(cache_read),0) AS cache_read,
           COALESCE(SUM(cache_write),0) AS cache_write,
           COALESCE(SUM(output),0) AS output,
           COALESCE(SUM(total_tokens),0) AS tokens,
           COALESCE(SUM(cost_usd),0) AS cost_usd,
           COALESCE(SUM(cost_cny),0) AS cost_cny
    FROM usage_event
    WHERE day LIKE ?
    GROUP BY hour, provider, cost_estimated
    ORDER BY hour
  `).all(like);
}

/** 区间版 24 小时消耗（跨天 LIKE 'YYYY-MM-DD' 列表 → 用范围比较） */
export function hourSeriesRange(db, from, to) {
  return db.prepare(`
    SELECT CAST(strftime('%H', ts / 1000, 'unixepoch', 'localtime') AS INTEGER) AS hour,
           provider,
           cost_estimated,
           COUNT(*) AS events,
           COALESCE(SUM(input_fresh),0) AS input_fresh,
           COALESCE(SUM(cache_read),0) AS cache_read,
           COALESCE(SUM(cache_write),0) AS cache_write,
           COALESCE(SUM(output),0) AS output,
           COALESCE(SUM(total_tokens),0) AS tokens,
           COALESCE(SUM(cost_usd),0) AS cost_usd,
           COALESCE(SUM(cost_cny),0) AS cost_cny
    FROM usage_event
    WHERE day BETWEEN ? AND ?
    GROUP BY hour, provider, cost_estimated
    ORDER BY hour
  `).all(from, to);
}

export function sessionTotals(db, like, limit = 8) {
  return db.prepare(`
    SELECT session_id,
           provider,
           project_path,
           MAX(day) AS last_day,
           COUNT(*) AS events,
           SUM(total_tokens) AS tokens,
           COALESCE(SUM(credit), 0) AS credit,
           COALESCE(SUM(cost_usd), 0) AS cost_usd,
           COALESCE(SUM(cost_cny), 0) AS cost_cny
    FROM usage_event
    WHERE day LIKE ? AND session_id IS NOT NULL
    GROUP BY session_id
    ORDER BY tokens DESC
    LIMIT ?
  `).all(like, limit);
}

export function overallTotals(db) {
  return db.prepare(`
    SELECT COUNT(*) AS events,
           COALESCE(SUM(total_tokens), 0) AS tokens,
           MIN(day) AS first_day,
           MAX(day) AS last_day
    FROM usage_event
  `).get();
}

// ---- v3 新增：费用口径拆分 / 未计价 / 明细 / 健康 ----

/** 按 provider × 是否估算 聚合原币费用，JS 层再折 CNY 汇总。 */
export function costSplitRows(db, like) {
  return db.prepare(`
    SELECT provider, cost_estimated,
           COUNT(*) AS events,
           COALESCE(SUM(cost_usd), 0) AS cost_usd,
           COALESCE(SUM(cost_cny), 0) AS cost_cny,
           COALESCE(SUM(credit), 0) AS credit,
           SUM(CASE WHEN cost_usd IS NULL AND cost_cny IS NULL AND credit IS NULL AND COALESCE(price_confidence,'') <> 'covered' THEN 1 ELSE 0 END) AS unpriced
    FROM usage_event
    WHERE day LIKE ?
    GROUP BY provider, cost_estimated
  `).all(like);
}

/**
 * 范围外的 provider（数据保留但不纳入本工具的计价口径）。
 * 未计价清单需排除它们，否则会把"范围外工具没配价"误报成"欠价"。
 */
export const OUT_OF_SCOPE_PROVIDERS = ['codex-cli', 'kimi-code'];

const IN_SCOPE_FILTER = OUT_OF_SCOPE_PROVIDERS.map(() => 'provider <> ?').join(' AND ');

/**
 * 未计价模型清单（"该补价了"的行动项）。
 * 只保留范围内 provider —— 范围外工具缺价属预期，不是欠价。
 */
export function unpricedModels(db, like) {
  const params = [like, ...OUT_OF_SCOPE_PROVIDERS];
  return db.prepare(`
    SELECT model, provider,
           COUNT(*) AS events,
           SUM(total_tokens) AS tokens
    FROM usage_event
    WHERE day LIKE ? AND cost_usd IS NULL AND cost_cny IS NULL AND credit IS NULL
      AND COALESCE(price_confidence,'') <> 'covered'
      AND ${IN_SCOPE_FILTER}
    GROUP BY model, provider
    ORDER BY tokens DESC
  `).all(...params);
}

export function providerHealth(db) {
  return db.prepare(`
    SELECT provider,
           COUNT(*) AS events,
           MAX(ts) AS last_ts,
           MAX(ingested_at) AS last_ingest
    FROM usage_event
    GROUP BY provider
  `).all();
}

export function eventsPage(db, { provider, model, day, limit = 50, offset = 0 } = {}) {
  const where = [];
  const params = [];
  if (provider) { where.push('provider = ?'); params.push(provider); }
  if (model) { where.push('model = ?'); params.push(model); }
  if (day) {
    // 精确日期（YYYY-MM-DD）用 = 走 idx_usage_day_ts（0.2ms）
    // 月份（YYYY-MM）用范围匹配走 idx_usage_day_ts（LIKE 前缀不走索引 → 全表扫）
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      where.push('day = ?'); params.push(day);
    } else if (/^\d{4}-\d{2}$/.test(day)) {
      const [y, m] = day.split('-').map(Number);
      const next = `${y + (m === 12 ? 1 : 0)}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`;
      where.push('day >= ? AND day < ?'); params.push(`${day}-01`, next);
    } else {
      where.push('day LIKE ?'); params.push(day.includes('%') ? day : `${day}%`);
    }
  }
  const sql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM usage_event ${sql}`).get(...params).n);
  // ORDER BY ts DESC LIMIT：让 planner 走 ts 索引反向遍历 + 过滤（找到 limit 行即停），
  // 比走 day 索引 + TEMP B-tree 排序全量匹配行快得多（42ms → 2.4ms）。
  // 有 provider / model 筛选时走对应的 (provider/model, ts) 复合索引。
  let hint = 'idx_usage_ts';
  if (provider) hint = 'idx_usage_provider_ts';
  else if (model) hint = 'idx_usage_model_ts';
  else if (day && /^\d{4}-\d{2}-\d{2}$/.test(day)) hint = 'idx_usage_day_ts';
  const rows = db.prepare(`
    SELECT dedupe_key, provider, ts, day, model, model_raw,
           input_fresh, output, cache_read, cache_write, total_tokens,
           credit, cost_usd, cost_cny, cost_estimated, price_id, price_confidence, thinking,
           session_id, project_path
    FROM usage_event INDEXED BY ${hint}
    ${sql}
    ORDER BY ts DESC
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset);
  return { total, rows };
}

/**
 * 全库模型清单（价格表页下拉选项来源）。
 * inScopeOnly=true 时排除范围外 provider —— 用于"未计价清单"（避免范围外工具缺价被误报成欠价）。
 */
export function distinctModels(db, inScopeOnly = false) {
  const filter = inScopeOnly ? ` AND ${IN_SCOPE_FILTER}` : '';
  const params = inScopeOnly ? [...OUT_OF_SCOPE_PROVIDERS] : [];
  return db.prepare(`
    SELECT model, provider, COUNT(*) AS events, SUM(total_tokens) AS tokens,
           SUM(CASE WHEN cost_usd IS NULL AND cost_cny IS NULL AND credit IS NULL AND COALESCE(price_confidence,'') <> 'covered' THEN 1 ELSE 0 END) AS unpriced
    FROM usage_event
    WHERE 1=1 ${filter}
    GROUP BY model, provider
    ORDER BY tokens DESC
  `).all(...params);
}

export function sessionDetail(db, sessionId) {
  return db.prepare(`
    SELECT day, provider, model,
           COUNT(*) AS events,
           SUM(input_fresh) AS input_fresh,
           SUM(output) AS output,
           SUM(cache_read) AS cache_read,
           SUM(cache_write) AS cache_write,
           SUM(total_tokens) AS tokens,
           COALESCE(SUM(credit), 0) AS credit,
           COALESCE(SUM(cost_usd), 0) AS cost_usd,
           COALESCE(SUM(cost_cny), 0) AS cost_cny,
           MAX(project_path) AS project_path
    FROM usage_event
    WHERE session_id = ?
    GROUP BY day, provider, model
    ORDER BY day, tokens DESC
  `).all(sessionId);
}

/** 每日费用拆分（精确 / 估算），原币双列，JS 层折 CNY。 */
export function dayCostSplit(db, like) {
  return db.prepare(`
    SELECT day, cost_estimated,
           COALESCE(SUM(cost_usd), 0) AS cost_usd,
           COALESCE(SUM(cost_cny), 0) AS cost_cny
    FROM usage_event
    WHERE day LIKE ?
    GROUP BY day, cost_estimated
    ORDER BY day
  `).all(like);
}

export function exportRows(db, like) {
  return db.prepare(`
    SELECT day,
           provider,
           model,
           COUNT(*) AS events,
           SUM(input_fresh) AS input_fresh,
           SUM(output) AS output,
           SUM(cache_read) AS cache_read,
           SUM(cache_write) AS cache_write,
           SUM(total_tokens) AS tokens,
           COALESCE(SUM(credit), 0) AS credit,
           COALESCE(SUM(cost_usd), 0) AS cost_usd,
           COALESCE(SUM(cost_cny), 0) AS cost_cny,
           MAX(price_confidence) AS price_confidence
    FROM usage_event
    WHERE day LIKE ?
    GROUP BY day, provider, model
    ORDER BY day, provider, tokens DESC
  `).all(like);
}
// ---- v4 单模型深度页 ----

export function modelDaySeries(db, model, like) {
  return db.prepare(`
    SELECT day,
           SUM(input_fresh) AS input_fresh,
           SUM(output) AS output,
           SUM(cache_read) AS cache_read,
           SUM(cache_write) AS cache_write,
           SUM(total_tokens) AS tokens,
           SUM(thinking) AS thinking,
           COUNT(*) AS events
    FROM usage_event
    WHERE model = ? AND day LIKE ?
    GROUP BY day ORDER BY day
  `).all(model, like);
}

export function modelTotalsOne(db, model, like) {
  return db.prepare(`
    SELECT COUNT(*) AS events,
           COALESCE(SUM(input_fresh),0) AS input_fresh,
           COALESCE(SUM(output),0) AS output,
           COALESCE(SUM(cache_read),0) AS cache_read,
           COALESCE(SUM(cache_write),0) AS cache_write,
           COALESCE(SUM(total_tokens),0) AS tokens,
           COALESCE(SUM(thinking),0) AS thinking,
           COALESCE(SUM(credit),0) AS credit,
           COUNT(DISTINCT session_id) AS sessions
    FROM usage_event WHERE model = ? AND day LIKE ?
  `).get(model, like);
}

export function modelCostSplit(db, model, like) {
  return db.prepare(`
    SELECT cost_estimated,
           COALESCE(SUM(cost_usd),0) AS cost_usd,
           COALESCE(SUM(cost_cny),0) AS cost_cny
    FROM usage_event WHERE model = ? AND day LIKE ?
    GROUP BY cost_estimated
  `).all(model, like);
}

export function modelSessions(db, model, like, limit = 10) {
  return db.prepare(`
    SELECT session_id, MAX(project_path) AS project_path,
           COUNT(*) AS events, SUM(total_tokens) AS tokens,
           COALESCE(SUM(credit),0) AS credit,
           COALESCE(SUM(cost_usd),0) AS cost_usd,
           COALESCE(SUM(cost_cny),0) AS cost_cny
    FROM usage_event
    WHERE model = ? AND day LIKE ? AND session_id IS NOT NULL
    GROUP BY session_id ORDER BY tokens DESC LIMIT ?
  `).all(model, like, limit);
}

// ---- v1.5 每日 / 区间聚合 ----

const TOKEN_COLS = `COUNT(*) AS events,
  COALESCE(SUM(input_fresh),0) AS input_fresh,
  COALESCE(SUM(output),0) AS output,
  COALESCE(SUM(cache_read),0) AS cache_read,
  COALESCE(SUM(cache_write),0) AS cache_write,
  COALESCE(SUM(total_tokens),0) AS tokens,
  COALESCE(SUM(thinking),0) AS thinking,
  COALESCE(SUM(credit),0) AS credit,
  COUNT(DISTINCT session_id) AS sessions,
  COUNT(DISTINCT day) AS active_days`;

export function dayTotalsFor(db, date) {
  return db.prepare(`SELECT ${TOKEN_COLS} FROM usage_event WHERE day = ?`).get(date);
}

export function dayByProvider(db, date) {
  return db.prepare(`
    SELECT provider, COUNT(*) AS events, SUM(total_tokens) AS tokens,
           SUM(input_fresh) AS input_fresh, SUM(cache_read) AS cache_read,
           SUM(output) AS output, COALESCE(SUM(credit),0) AS credit
    FROM usage_event WHERE day = ? GROUP BY provider ORDER BY tokens DESC
  `).all(date);
}

export function dayByHour(db, date) {
  return db.prepare(`
    SELECT CAST(strftime('%H', ts / 1000, 'unixepoch', 'localtime') AS INTEGER) AS hour,
           COUNT(*) AS events, SUM(total_tokens) AS tokens
    FROM usage_event WHERE day = ? GROUP BY hour ORDER BY hour
  `).all(date);
}

export function dayByModel(db, date, limit = 10) {
  return db.prepare(`
    SELECT model, provider, COUNT(*) AS events, SUM(total_tokens) AS tokens
    FROM usage_event WHERE day = ? GROUP BY model, provider ORDER BY tokens DESC LIMIT ?
  `).all(date, limit);
}

export function dayCostRows(db, date) {
  return db.prepare(`
    SELECT cost_estimated,
           COALESCE(SUM(cost_usd),0) AS cost_usd,
           COALESCE(SUM(cost_cny),0) AS cost_cny,
           COALESCE(SUM(credit),0) AS credit,
           SUM(CASE WHEN cost_usd IS NULL AND cost_cny IS NULL AND credit IS NULL
                    AND COALESCE(price_confidence,'') <> 'covered' THEN 1 ELSE 0 END) AS unpriced
    FROM usage_event WHERE day = ? GROUP BY cost_estimated
  `).all(date);
}

export function rangeTotals(db, from, to) {
  return db.prepare(`SELECT ${TOKEN_COLS} FROM usage_event WHERE day BETWEEN ? AND ?`).get(from, to);
}

export function rangeSeries(db, from, to) {
  return db.prepare(`
    SELECT day, provider, COUNT(*) AS events, SUM(total_tokens) AS tokens,
           SUM(input_fresh) AS input_fresh, SUM(cache_read) AS cache_read,
           SUM(cache_write) AS cache_write, SUM(output) AS output
    FROM usage_event WHERE day BETWEEN ? AND ? GROUP BY day, provider ORDER BY day
  `).all(from, to);
}

export function rangeProviders(db, from, to) {
  return db.prepare(`
    SELECT provider, COUNT(*) AS events, SUM(total_tokens) AS tokens,
           SUM(input_fresh) AS input_fresh, SUM(cache_read) AS cache_read,
           SUM(output) AS output, COALESCE(SUM(credit),0) AS credit
    FROM usage_event WHERE day BETWEEN ? AND ? GROUP BY provider ORDER BY tokens DESC
  `).all(from, to);
}

export function rangeModels(db, from, to, limit = 20) {
  return db.prepare(`
    SELECT model, provider, COUNT(*) AS events, SUM(total_tokens) AS tokens,
           COALESCE(SUM(cost_usd),0) AS cost_usd, COALESCE(SUM(cost_cny),0) AS cost_cny
    FROM usage_event WHERE day BETWEEN ? AND ? GROUP BY model, provider ORDER BY tokens DESC LIMIT ?
  `).all(from, to, limit);
}

export function rangeUnpriced(db, from, to) {
  const params = [from, to, ...OUT_OF_SCOPE_PROVIDERS];
  return db.prepare(`
    SELECT model, provider, COUNT(*) AS events, SUM(total_tokens) AS tokens
    FROM usage_event
    WHERE day BETWEEN ? AND ? AND cost_usd IS NULL AND cost_cny IS NULL AND credit IS NULL
      AND COALESCE(price_confidence,'') <> 'covered'
      AND ${IN_SCOPE_FILTER}
    GROUP BY model, provider ORDER BY tokens DESC
  `).all(...params);
}

export function rangeCostSplit(db, from, to) {
  return db.prepare(`
    SELECT cost_estimated,
           COALESCE(SUM(cost_usd),0) AS cost_usd,
           COALESCE(SUM(cost_cny),0) AS cost_cny,
           COALESCE(SUM(credit),0) AS credit,
           SUM(CASE WHEN cost_usd IS NULL AND cost_cny IS NULL AND credit IS NULL
                    AND COALESCE(price_confidence,'') <> 'covered' THEN 1 ELSE 0 END) AS unpriced
    FROM usage_event WHERE day BETWEEN ? AND ? GROUP BY cost_estimated
  `).all(from, to);
}

export function rangeCostByDay(db, from, to) {
  return db.prepare(`
    SELECT day, cost_estimated,
           COALESCE(SUM(cost_usd),0) AS cost_usd,
           COALESCE(SUM(cost_cny),0) AS cost_cny
    FROM usage_event WHERE day BETWEEN ? AND ? GROUP BY day, cost_estimated ORDER BY day
  `).all(from, to);
}

/**
 * 按项目（工作目录）聚合（v1.13.0）
 * 按 (project_path, provider) 分组，带 token 四分与费用原币；
 * 路径的"是否算真项目"由 core/project-path.mjs 分类（会话/临时目录折叠）。
 */
export function projectTotals(db, from, to) {
  return db.prepare(`
    SELECT project_path, provider,
           COUNT(*) AS events,
           COALESCE(SUM(input_fresh),0) AS input_fresh,
           COALESCE(SUM(cache_read),0) AS cache_read,
           COALESCE(SUM(cache_write),0) AS cache_write,
           COALESCE(SUM(output),0) AS output,
           COALESCE(SUM(total_tokens),0) AS tokens,
           COALESCE(SUM(cost_usd),0) AS cost_usd,
           COALESCE(SUM(cost_cny),0) AS cost_cny,
           COALESCE(SUM(credit),0) AS credit
    FROM usage_event
    WHERE day BETWEEN ? AND ?
    GROUP BY project_path, provider
  `).all(from, to);
}
