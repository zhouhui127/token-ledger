// 分发包生成：git archive HEAD -> dist/token-ledger-v<version>.zip
// 只打包仓库里已提交的文件（git archive HEAD），个人数据本就在仓库外（~/.token-dashboard）
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
const out = path.join(ROOT, 'dist', `token-ledger-v${pkg.version}.zip`);
const r = spawnSync(
  'git',
  ['archive', '--format=zip', '-o', out, 'HEAD', '--', '.'],
  { cwd: ROOT, encoding: 'utf8' },
);
if (r.status !== 0) {
  console.error(r.stderr || r.stdout);
  process.exit(1);
}
console.log(`dist: ${out} (${fs.statSync(out).size} bytes)`);