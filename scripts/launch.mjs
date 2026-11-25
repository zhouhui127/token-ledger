// 桌面启动器：确保 web + daemon 在跑，然后开浏览器 app-mode 无框窗口（桌面应用形态）。
// 用法: node scripts/launch.mjs [--check] [--no-browser]
//   --check      只确保服务在跑并报告状态，不开窗口（供验收/脚本调用）
//   --no-browser 确保服务在跑但不开窗口
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const PORT = Number(process.env.TOKEN_DASHBOARD_PORT || 7789);
const BASE = `http://127.0.0.1:${PORT}`;

function probe() {
  return new Promise((resolve) => {
    const req = http.get(BASE + '/api/summary', (r) => {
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
const noBrowser = process.argv.includes('--no-browser');

if (!(await probe())) {
  spawn(
    process.execPath,
    [path.join(ROOT, 'src', 'index.mjs'), 'web', '--port', String(PORT), '--no-open', '--no-sync'],
    { detached: true, stdio: 'ignore', cwd: ROOT },
  ).unref();
  if (!(await waitReady(15000))) {
    console.error('web 服务启动失败（15s 未就绪）');
    process.exit(1);
  }
}

// daemon 自带 pid 检查：已在跑则立即退出，不会重复启动
spawn(process.execPath, [path.join(ROOT, 'src', 'index.mjs'), 'daemon'], {
  detached: true,
  stdio: 'ignore',
  cwd: ROOT,
}).unref();

if (checkOnly) {
  console.log(JSON.stringify({ web: await probe(), url: BASE }));
  process.exit(0);
}

if (!noBrowser) {
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const browser = fs.existsSync(edge) ? edge : fs.existsSync(chrome) ? chrome : null;
  const appLnk = path.join(ROOT, 'desktop', 'app-window.lnk');
  if (browser && fs.existsSync(appLnk)) {
    // 经 explorer 委托快捷方式开窗（用户 shell 进程，GUI 可见；node 直接 spawn 实测不生效）
    spawn('explorer.exe', [appLnk], { detached: true, stdio: 'ignore' }).unref();
  } else if (browser) {
    spawn(
      'powershell.exe',
      ['-NoProfile', '-Command', `Start-Process -FilePath '${browser}' -ArgumentList '--app=${BASE}','--window-size=1440,960'`],
      { detached: true, stdio: 'ignore', windowsHide: true },
    ).unref();
  } else {
    spawn('cmd', ['/c', 'start', '', BASE], { detached: true, stdio: 'ignore' }).unref();
  }
}
// 200% DPI 下 Edge 供任务栏 32 物理小图被放大=马赛克；外部 WM_SETICON 直供 64 光栅
if (!checkOnly) {
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-File', path.join(HERE, 'set-window-icon.ps1')],
    { encoding: 'utf8', timeout: 20000 },
  );
  if (r.stdout) console.log(r.stdout.trim());
}
console.log('Token Ledger 就绪:', BASE);