// 历史回填：thinking token（CC 日志 output_tokens_details.thinking_tokens）。
// 全量重读 CC 会话文件，按 dedupe_key 幂等更新（仅补 thinking=0 的行），不动其他列。
//
// 另含：补 ts=0 的历史行（MiniMax Code 的部分 usage 记录没有 timestamp 字段，
// 落成 1970-01-01 → 既匹配不到价格版本也从月度视图消失）。按 source 路径里的
// 会话目录时间回填 ts/day，随后需 reprice 才能把费用算出来。
import fs from 'node:fs';
import path from 'node:path';
import * as claudeCode from '../adapters/claude-code.mjs';
import { tsFromSessionPath } from '../adapters/minimax-code.mjs';
import { dayKey } from './normalize.mjs';
import { safeJson } from './jsonl.mjs';

export function backfillThinking(db) {
  const files = claudeCode.detect().files || [];
  const upd = db.prepare('UPDATE usage_event SET thinking = ? WHERE dedupe_key = ? AND thinking = 0');
  let scanned = 0;
  let updated = 0;
  db.exec('BEGIN');
  try {
    for (const file of files) {
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      for (const line of text.split('\n')) {
        if (!line.includes('"usage"')) continue;
        const rec = safeJson(line);
        if (!rec || rec.type !== 'assistant') continue;
        const u = rec.message?.usage;
        if (!u) continue;
        const th = Number(u.output_tokens_details?.thinking_tokens) || 0;
        if (!th) continue;
        const msgId = rec.message?.id;
        if (!msgId) continue;
        const sessionId = rec.sessionId || path.basename(file, '.jsonl');
        scanned++;
        const r = upd.run(th, `claude-code:${sessionId}:${msgId}`);
        updated += Number(r.changes) || 0;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { files: files.length, scanned, updated };
}

/**
 * 回填 ts=0 的历史行：用 source 路径里的会话目录时间（UTC）还原 ts 与 day。
 * 只改 ts=0 的行，不动其他列；改完需要 reprice 才能算出费用。
 */
export function backfillMissingTs(db) {
  const rows = db.prepare('SELECT rowid, source FROM usage_event WHERE ts = 0').all();
  const upd = db.prepare('UPDATE usage_event SET ts = ?, day = ? WHERE rowid = ? AND ts = 0');
  let updated = 0;
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const ts = tsFromSessionPath(r.source || '');
      if (!ts) continue;
      const res = upd.run(ts, dayKey(ts), r.rowid);
      updated += Number(res.changes) || 0;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { scanned: rows.length, updated };
}