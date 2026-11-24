// 历史回填：thinking token（CC 日志 output_tokens_details.thinking_tokens）。
// 全量重读 CC 会话文件，按 dedupe_key 幂等更新（仅补 thinking=0 的行），不动其他列。
import fs from 'node:fs';
import path from 'node:path';
import * as claudeCode from '../adapters/claude-code.mjs';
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