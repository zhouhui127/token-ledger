import fs from 'node:fs';
import crypto from 'node:crypto';

/**
 * Read only complete lines from `offset` to EOF.
 * A trailing partial line is left for the next run, so offset always sits on a
 * line boundary and re-parsing can never duplicate a half-written record.
 */
export function readNewLines(file, offset = 0) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { lines: [], nextOffset: offset, size: 0, missing: true };
  }

  const size = stat.size;
  if (size < offset) offset = 0; // file was rotated or truncated
  if (size === offset) return { lines: [], nextOffset: offset, size };

  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(size - offset);
  try {
    fs.readSync(fd, buf, 0, buf.length, offset);
  } finally {
    fs.closeSync(fd);
  }

  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl === -1) return { lines: [], nextOffset: offset, size };

  const lines = [];
  let lineStart = 0;
  for (let i = 0; i <= lastNl; i++) {
    if (buf[i] === 0x0a) {
      const text = buf.subarray(lineStart, i).toString('utf8').trim();
      if (text) lines.push({ text, start: offset + lineStart });
      lineStart = i + 1;
    }
  }

  return { lines, nextOffset: offset + lastNl + 1, size };
}

export function sha1(input) {
  return crypto.createHash('sha1').update(input).digest('hex');
}

export function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
