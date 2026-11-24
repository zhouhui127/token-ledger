import fs from 'node:fs';
import path from 'node:path';
import { insertEvents } from './db.mjs';
import { DATA_DIR } from './paths.mjs';
import { repriceAll } from './reprice.mjs';

const LAST_SYNC_PATH = path.join(DATA_DIR, 'last-sync.json');

// 各入口（CLI / 本地服务 / 守护进程）共用的同步流程：检测 → 解析 → 幂等入库。
// 每次同步落一份报告，供 UI 做解析失败 / 日志清理漏采告警。
export function runSync(db, adapters, cursor) {
  const results = [];
  let insertedTotal = 0;

  for (const a of adapters) {
    const det = a.detect();
    if (!det.found) {
      results.push({ id: a.id, name: a.name, skipped: true, detail: det.detail });
      continue;
    }
    const started = Date.now();
    try {
      const out = a.sync({ cursor, db });
      const inserted = insertEvents(db, out.events);
      insertedTotal += inserted;
      results.push({
        id: a.id,
        name: a.name,
        scanned: out.stats?.scanned ?? 0,
        events: out.events.length,
        inserted,
        ms: Date.now() - started,
        stats: out.stats,
      });
    } catch (err) {
      results.push({ id: a.id, name: a.name, error: String(err?.message || err) });
    }
  }

  // 订阅配额感知计价依赖月内累计，入库后全量重算修正（幂等，token 不动）
  if (insertedTotal > 0) {
    try {
      repriceAll(db);
    } catch {
      // 重算失败不影响入库，下次同步或手动 reprice 修正
    }
  }

  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      LAST_SYNC_PATH,
      JSON.stringify({ ts: Date.now(), insertedTotal, results }, null, 2),
    );
  } catch {
    // 报告写失败不影响同步
  }

  return { insertedTotal, results };
}

export function readLastSync() {
  try {
    return JSON.parse(fs.readFileSync(LAST_SYNC_PATH, 'utf8'));
  } catch {
    return null;
  }
}