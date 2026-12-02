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

/**
 * 轻量探测：找到第一个匹配文件就停（v1.14.0）。
 * 全量遍历要 80ms+，而"有没有数据"只需 0.7ms —— UI 状态卡用这个，别为显示一个计数扫全树。
 */
export function hasFileByExt(root, ext) {
  const stack = [[root, 0]];
  while (stack.length) {
    const [dir, depth] = stack.pop();
    if (depth > 12) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory()) stack.push([path.join(dir, e.name), depth + 1]);
      else if (e.isFile() && e.name.endsWith(ext)) return true;
    }
  }
  return false;
}
