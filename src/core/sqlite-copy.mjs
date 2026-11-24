import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// 运行时工具（如 ZCode / WorkBuddy）会锁住自己的库，先复制到临时目录再只读打开。
export function openReadonlyCopy(dbPath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-sqlite-'));
  const target = path.join(dir, 'copy.db');
  fs.copyFileSync(dbPath, target);
  for (const ext of ['-wal', '-shm']) {
    const src = dbPath + ext;
    if (fs.existsSync(src)) fs.copyFileSync(src, target + ext);
  }
  const db = new DatabaseSync(target, { readOnly: true });
  return {
    db,
    close() {
      try {
        db.close();
      } catch {
        // already closed
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
