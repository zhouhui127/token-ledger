// 悬浮小窗启动器：确保 web 在跑 → explorer 委托开 app 窗口 → 置顶+定位到右上角
// 用法: node scripts/launch-mini.mjs [--check]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const PORT = Number(process.env.TOKEN_DASHBOARD_PORT || 7789);
const MINI_PORT = Number(process.env.TOKEN_DASHBOARD_MINI_PORT || PORT + 1);
const BASE = `http://127.0.0.1:${PORT}`;
const MINI_BASE = `http://127.0.0.1:${MINI_PORT}`;

function probe() {
  return new Promise((resolve) => {
    const req = http.get(MINI_BASE + '/api/mini', (r) => {
      r.resume();
      resolve(r.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1500, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitReady(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await probe()) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

const checkOnly = process.argv.includes('--check');

if (!(await probe())) {
  spawn(
    process.execPath,
    [path.join(ROOT, 'src', 'index.mjs'), 'web', '--port', String(PORT), '--no-open', '--no-sync'],
    { detached: true, stdio: 'ignore', cwd: ROOT },
  ).unref();
  if (!(await waitReady(15000))) {
    console.error('web 服务启动失败');
    process.exit(1);
  }
}

if (checkOnly) {
  console.log(JSON.stringify({ web: await probe(), url: `${BASE}/mini` }));
  process.exit(0);
}

const lnk = path.join(ROOT, 'desktop', 'app-window-mini.lnk');
if (fs.existsSync(lnk)) {
  spawn('explorer.exe', [lnk], { detached: true, stdio: 'ignore' }).unref();
} else {
  // 快捷方式未生成：直接用浏览器可执行文件兜底
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const exe = fs.existsSync(edge) ? edge : fs.existsSync(chrome) ? chrome : null;
  if (!exe) {
    console.error('未找到 Edge/Chrome，且缺少 desktop/app-window-mini.lnk');
    process.exit(1);
  }
  spawn(exe, [`--app=${MINI_BASE}/mini`, '--window-size=380,560'], { detached: true, stdio: 'ignore' }).unref();
}

// 窗口起来后再定位+置顶（需等 Edge 创建窗口）
await new Promise((r) => setTimeout(r, 2500));
const pos = spawnSync('powershell.exe', ['-NoProfile', '-File', path.join(HERE, 'position-mini.ps1')], {
  encoding: 'utf8',
  timeout: 20000,
});
if (pos.stdout) console.log(pos.stdout.trim());
console.log('悬浮小窗已启动:', `${MINI_BASE}/mini`);
