import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME = os.homedir();
export const IS_WIN = process.platform === 'win32';

export const DATA_DIR =
  process.env.TOKEN_DASHBOARD_HOME || path.join(HOME, '.token-dashboard');
export const DB_PATH = path.join(DATA_DIR, 'usage.db');
export const CURSOR_PATH = path.join(DATA_DIR, 'cursor.json');

export function home(...parts) {
  return path.join(HOME, ...parts);
}

export function exists(p) {
  try {
    fs.statSync(p);
    return true;
  } catch {
    return false;
  }
}
