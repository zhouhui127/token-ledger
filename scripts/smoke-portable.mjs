// 跨平台冒烟：Windows / macOS / Linux 通用，且**空数据目录也能跑**（CI 专用）。
//
// 与 smoke-ui.mjs 的分工：
//   smoke-ui.mjs   —— 深度 UI 断言（Playwright），依赖本机真实数据（订阅/模型/会话），开发者本地用
//   smoke-portable —— 平台无关的接口与核心逻辑断言，CI 的 Windows/macOS 矩阵用这个
//
// 用法: node scripts/smoke-portable.mjs [--port 7811]
// 会话跑在独立的临时数据目录（TOKEN_DASHBOARD_HOME），**不碰用户真实数据**。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const ENTRY = path.join(ROOT, 'src', 'index.mjs');

const portIdx = process.argv.indexOf('--port');
const PORT = portIdx > 0 ? process.argv[portIdx + 1] : String(7811 + (process.pid % 200));
const BASE = `http://127.0.0.1:${PORT}`;

const DATA_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-portable-'));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
}

async function get(pathname) {
  const res = await fetch(BASE + pathname);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // 非 JSON（如 mini.txt / HTML）
  }
  return { status: res.status, text, json };
}

function startServer() {
  const child = spawn(
    process.execPath,
    [ENTRY, 'web', '--port', PORT, '--no-open', '--no-sync'],
    {
      cwd: ROOT,
      env: { ...process.env, TOKEN_DASHBOARD_HOME: DATA_HOME },
      stdio: 'ignore',
      windowsHide: true,
    },
  );
  return child;
}

async function waitReady(ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const res = await fetch(BASE + '/api/summary');
      if (res.ok) return true;
    } catch {
      // 还没起来
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

const server = startServer();
let exitCode = 0;

try {
  const ok = await waitReady();
  if (!ok) {
    check('服务启动并监听 127.0.0.1', false, `${PORT} 端口 20s 未就绪`);
    throw new Error('server not ready');
  }
  check('服务启动并监听 127.0.0.1', true, `port ${PORT}`);

  // --- 数据目录隔离 ---
  check('数据目录隔离到临时 HOME', fs.existsSync(path.join(DATA_HOME, 'usage.db')), DATA_HOME);

  // --- summary ---
  const sum = await get('/api/summary');
  check('/api/summary 200', sum.status === 200, `status ${sum.status}`);
  const s = sum.json || {};
  check(
    'summary 结构完整',
    typeof s.month === 'string' &&
      s.totals &&
      typeof s.totals.tokens === 'number' &&
      Array.isArray(s.hours) &&
      s.hours.length === 24 &&
      Array.isArray(s.projects) &&
      Array.isArray(s.providers) &&
      Array.isArray(s.models),
    `hours=${Array.isArray(s.hours) ? s.hours.length : '?'} projects=${Array.isArray(s.projects) ? s.projects.length : '?'}`,
  );
  check(
    '空库不报错（tokens=0 / 无事件）',
    s.totals && s.totals.tokens === 0 && (!s.events || s.events.length === 0),
    `tokens=${s.totals ? s.totals.tokens : '?'}`,
  );
  check('dbPath 落在隔离目录', String(s.dbPath || '').startsWith(DATA_HOME), String(s.dbPath || ''));

  // --- 其余只读接口 ---
  for (const p of [
    '/api/range?from=2000-01-01&to=2099-12-31',
    '/api/events',
    '/api/prices',
    '/api/cache',
    '/api/health',
    '/api/status',
    '/api/compare',
    '/api/day?date=2000-01-01',
    '/api/imports',
  ]) {
    const r = await get(p);
    check(`GET ${p.split('?')[0]} → 200`, r.status === 200, `status ${r.status}`);
  }
  // 不存在的 id → 404 是正确行为，只要求不是 500
  for (const p of ['/api/model?model=nope', '/api/session?id=nope']) {
    const r = await get(p);
    check(`GET ${p.split('?')[0]} 不 500`, r.status !== 500, `status ${r.status}`);
  }

  // --- mini.txt（桌面挂件用的纯文本载荷）---
  const mini = await get('/api/mini.txt');
  check(
    'mini.txt 含关键字段',
    mini.status === 200 &&
      /tokens=/.test(mini.text) &&
      /exact=/.test(mini.text) &&
      /est=/.test(mini.text) &&
      /hours=/.test(mini.text),
    mini.text.split('\n').slice(0, 2).join(' | ').slice(0, 60),
  );

  // --- 首页与静态资源 ---
  const home = await get('/');
  check(
    '首页 HTML 正常',
    home.status === 200 && /Token Ledger/.test(home.text) && /24 小时消耗/.test(home.text),
    `status ${home.status}`,
  );
  const miniPage = await get('/mini');
  check('mini 页面正常', miniPage.status === 200 && /<html/i.test(miniPage.text), `status ${miniPage.status}`);

  // --- 写接口：空库下同步应安全返回 ---
  const sync = await fetch(BASE + '/api/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const syncJson = await sync.json().catch(() => ({}));
  check('POST /api/sync 不 500', sync.status < 500, `status ${sync.status}`);

  const reprice = await fetch(BASE + '/api/reprice', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  check('POST /api/reprice 不 500', reprice.status < 500, `status ${reprice.status}`);

  // --- 适配器在"什么都没装"的机器上不得抛错 ---
  const { ADAPTERS } = await import(pathToFileURL(path.join(ROOT, 'src', 'adapters', 'index.mjs')).href);
  let adapterErr = '';
  for (const a of ADAPTERS) {
    try {
      const det = typeof a.detectLite === 'function' ? a.detectLite() : a.detect();
      if (!det || typeof det !== 'object') adapterErr += `${a.channel}:bad-shape `;
    } catch (e) {
      adapterErr += `${a.channel}:${e.message} `;
    }
  }
  check(`${ADAPTERS.length} 个适配器探测不抛错`, !adapterErr, adapterErr.trim());

  // --- 定价引擎：内置价格表可用（构造一条事件算钱）---
  const { loadPricing, estimateCost } = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'pricing.mjs')).href);
  const pricing = loadPricing();
  const entries = Array.isArray(pricing.entries) ? pricing.entries : [];
  check('内置价格表非空', entries.length > 0, `${entries.length} 条`);
  let priced = null;
  for (const e of entries) {
    // 价格条目用 match 正则匹配模型名 → 反推一个必然能命中的样例模型名
    const sample = String(e.match || '')
      .replace(/^\^/, '')
      .replace(/\$$/, '')
      .replace(/\\\./g, '.');
    if (!sample) continue;
    const r = estimateCost(
      sample,
      { inputFresh: 1000, output: 500, cacheRead: 0, cacheWrite: 0 },
      e.effectiveFrom || '2026-06-01',
    );
    if (r && r.priced) {
      priced = { model: sample, r };
      break;
    }
  }
  check(
    '定价引擎能算出费用',
    Boolean(priced),
    priced ? `${priced.model} → ${priced.r.cny ?? priced.r.usd} ${priced.r.currency || ''}` : '没有可计价条目',
  );

  // --- 缓存接口可用 ---
  const cache = await get('/api/cache');
  check(
    '/api/cache 含命中率字段',
    Boolean(cache.json && cache.json.summary && typeof cache.json.summary.hitRate === 'number'),
    JSON.stringify(cache.json || {}).slice(0, 90),
  );
} catch (e) {
  check('冒烟执行未抛异常', false, String(e && e.message ? e.message : e));
} finally {
  try {
    server.kill();
  } catch {
    // 已退出
  }
  // 清理临时数据目录
  try {
    fs.rmSync(DATA_HOME, { recursive: true, force: true });
  } catch {
    // Windows 上偶尔被占用，留着也无妨
  }
}

const fail = results.filter((r) => !r.ok);
console.log('');
console.log(`合计 ${results.length} 项：PASS ${results.length - fail.length}，FAIL ${fail.length}`);
if (fail.length) {
  fail.forEach((f) => console.log(`  FAIL: ${f.name}`));
  exitCode = 1;
}
process.exit(exitCode);
