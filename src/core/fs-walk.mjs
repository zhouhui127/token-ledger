import fs from 'node:fs';
import path from 'node:path';

export function walkFiles(root, filter, out = [], depth = 0) {
  if (depth > 12) return out;
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(root, e.name);
    if (e.isDirectory()) walkFiles(p, filter, out, depth + 1);
    else if (e.isFile() && filter(p, e.name)) out.push(p);
  }
  return out;
}

export function listByExt(root, ext) {
  return walkFiles(root, (_p, name) => name.endsWith(ext));
}
