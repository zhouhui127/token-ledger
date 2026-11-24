import fs from 'node:fs';
import { DATA_DIR, CURSOR_PATH } from './paths.mjs';

const EMPTY = () => ({ files: {}, sqlite: {} });

export function loadCursor() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CURSOR_PATH, 'utf8'));
    return {
      files: parsed.files || {},
      sqlite: parsed.sqlite || {},
    };
  } catch {
    return EMPTY();
  }
}

export function saveCursor(cursor) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CURSOR_PATH, JSON.stringify(cursor, null, 2));
}
