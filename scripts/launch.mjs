// 桌面启动器：确保 web + daemon 在跑，然后开浏览器 app-mode 无框窗口（桌面应用形态）。
// 用法: node scripts/launch.mjs [--check] [--no-browser]
//   --check      只确保服务在跑并报告状态，不开窗口（供验收/脚本调用）
//   --no-browser 确保服务在跑但不开窗口
//
// 注意：所有子进程都必须带 windowsHide —— node/powershell 是控制台程序，
// 不带该参数会各自新分配一个黑控制台（用户曾反馈"疯狂弹黑框"）。
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const PORT = Number(process.env.TOKEN_DASHBOARD_PORT || 7789);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR =
  process.env.TOKEN_DASHBOARD_HOME || path.join(os.homedir(), '.token-dashboard');
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

/** 端口就绪探测（TCP 直连，毫秒级；不用 HTTP 以免 summary 计算拖慢启动） */
function probe() {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: PORT });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
    sock.setTimeout(800, () => finish(false));
  });
}

async function waitReady(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await probe()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

/** 守护进程是否已在跑（读 pid 探活，避免重复拉起） */
function daemonAlive() {
  try {
    const pid = Number(fs.readFileSync(path.join(DATA_DIR, 'daemon.pid'), 'utf8').trim());
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const checkOnly = process.argv.includes('--check');
const noBrowser = process.argv.includes('--no-browser');

if (!(await probe())) {
  spawn(
    process.execPath,
    [path.join(ROOT, 'src', 'index.mjs'), 'web', '--port', String(PORT), '--no-open', '--no-sync'],
    { detached: true, stdio: 'ignore', windowsHide: true, cwd: ROOT },
  ).unref();
  if (!(await waitReady(15000))) {
    console.error('web 服务启动失败（15s 未就绪）');
    process.exit(1);
  }
}

// daemon 已在跑就别再拉（否则每次点击图标都多一个进程 + 控制台闪现）
if (!daemonAlive()) {
  spawn(process.execPath, [path.join(ROOT, 'src', 'index.mjs'), 'daemon'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: ROOT,
  }).unref();
}

if (checkOnly) {
  console.log(JSON.stringify({ web: await probe(), url: BASE }));
  process.exit(0);
}

if (!noBrowser) {
  if (IS_WIN) {
    const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
    const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const browser = fs.existsSync(edge) ? edge : fs.existsSync(chrome) ? chrome : null;
    const appLnk = path.join(ROOT, 'desktop', 'app-window.lnk');
    if (browser && fs.existsSync(appLnk)) {
      // 经 explorer 委托快捷方式开窗（用户 shell 进程，GUI 可见；node 直接 spawn 实测不生效）
      spawn('explorer.exe', [appLnk], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (browser) {
      spawn(
        'powershell.exe',
        ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', `Start-Process -FilePath '${browser}' -ArgumentList '--app=${BASE}','--window-size=1440,960'`],
        { detached: true, stdio: 'ignore', windowsHide: true },
      ).unref();
    } else {
      spawn('cmd', ['/c', 'start', '', BASE], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
  } else if (IS_MAC) {
    // macOS：open -na "<App>" --args --app=URL → 独立实例的无框 app 窗口（等价 Windows 的 app-mode）
    const apps = ['Google Chrome', 'Microsoft Edge', 'Chromium', 'Brave Browser'];
    const found = apps.find((a) => fs.existsSync(path.join('/Applications', `${a}.app`)));
    if (found) {
      spawn(
        'open',
        ['-na', found, '--args', `--app=${BASE}`, '--window-size=1440,960'],
        { detached: true, stdio: 'ignore' },
      ).unref();
    } else {
      spawn('open', [BASE], { detached: true, stdio: 'ignore' }).unref();
    }
  } else {
    spawn('xdg-open', [BASE], { detached: true, stdio: 'ignore' }).unref();
  }
}

// 200% DPI 下 Edge 供任务栏 32 物理小图被放大=马赛克；外部 WM_SETICON 直供 64 光栅。
// 该 ps1 首次运行要现场编译 C#（数秒），故：仅挂件启用时才跑、隐藏窗口、异步不阻塞开窗。
// macOS/Linux 无 WinForms 挂件，跳过。
if (!checkOnly && IS_WIN) {
  let widgetOn = false;
  try {
    const res = await fetch(`${BASE}/api/widget`);
    const j = await res.json();
    widgetOn = Boolean(j.widget && j.widget.enabled);
  } catch {
    widgetOn = false;
  }
  if (widgetOn) {
    spawn(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-File', path.join(HERE, 'set-window-icon.ps1')],
      { detached: true, stdio: 'ignore', windowsHide: true },
    ).unref();
  }
}
console.log('Token Ledger 就绪:', BASE);
