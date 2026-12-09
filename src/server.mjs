import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ADAPTERS } from './adapters/index.mjs';
import { loadCursor, saveCursor } from './core/cursor.mjs';
import {
  costSplitRows,
  createImportBatch,
  dayByHour,
  dayByModel,
  dayByProvider,
  dayCostRows,
  dayTotalsFor,
  dayCostSplit,
  distinctModels,
  eventsPage,
  exportRows,
  finishImportBatch,
  hourSeries,
  hourSeriesRange,
  insertEvents,
  listImportBatches,
  listMonths,
  modelCostSplit,
  modelDaySeries,
  modelSessions,
  modelTotals,
  modelTotalsOne,
  monthTotals,
  openDb,
  overallTotals,
  projectTotals,
  providerDaySeries,
  providerDayTotals,
  providerHealth,
  rangeCostByDay,
  rangeCostSplit,
  rangeModels,
  rangeProviders,
  rangeSeries,
  rangeTotals,
  rangeUnpriced,
  sessionDetail,
  sessionTotals,
  undoImportBatch,
  unpricedModels,
} from './core/db.mjs';
import { csvTemplate, parseImport } from './core/importer.mjs';
import { TtlCache } from './core/cache.mjs';
import { DATA_DIR, DB_PATH, HOME } from './core/paths.mjs';
import {
  classifyPath,
  displayPath,
  KIND_HOME,
  KIND_NOPATH,
  KIND_OTHER,
  KIND_PROJECT,
} from './core/project-path.mjs';
import { buildReportMd } from './core/report-md.mjs';
import { zipStore, zipRead } from './core/zip.mjs';
import { closeDb } from './core/db.mjs';
import { loadPricing, saveSettings, saveUserPrices, toCny } from './core/pricing.mjs';
import { repriceAll } from './core/reprice.mjs';
import { readLastSync, runSync } from './core/sync.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX_HTML = path.join(HERE, 'web', 'index.html');

function currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

let miniCache = null;

const DEFAULT_WIDGET = { enabled: true, topmost: true, size: 'small', posX: null, posY: null, posSeq: 0 };
const WIDGET_EXE = path.join(HERE, '..', 'desktop', 'token-ledger-widget.exe');
// macOS 挂件是 Swift 编的 .app（由 CI 预编译，用户机器无需 Xcode）
const WIDGET_MAC_APP = path.join(HERE, '..', 'desktop', 'macos', 'TokenLedgerWidget.app');
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

function widgetRunning() {
  if (IS_MAC) {
    try {
      const r = spawnSync('pgrep', ['-f', 'TokenLedgerWidget'], { encoding: 'utf8' });
      return r.status === 0 && Boolean((r.stdout || '').trim());
    } catch {
      return false;
    }
  }
  try {
    const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq token-ledger-widget.exe', '/NH'], { encoding: 'utf8', windowsHide: true });
    return r.status === 0 && /token-ledger-widget\.exe/i.test(r.stdout || '');
  } catch {
    return false;
  }
}

function startWidget() {
  try {
    if (IS_MAC) {
      const bin = path.join(WIDGET_MAC_APP, 'Contents', 'MacOS', 'TokenLedgerWidget');
      if (!fs.existsSync(bin)) return false;
      spawn(bin, [], { detached: true, stdio: 'ignore' }).unref();
      return true;
    }
    if (!fs.existsSync(WIDGET_EXE)) return false;
    spawn(WIDGET_EXE, [], { detached: true, stdio: 'ignore' }).unref();
    return true;
  } catch {
    return false;
  }
}

function stopWidget() {
  try {
    if (IS_MAC) {
      spawnSync('pkill', ['-f', 'TokenLedgerWidget'], { encoding: 'utf8' });
      return;
    }
    spawnSync('taskkill', ['/IM', 'token-ledger-widget.exe', '/F'], { encoding: 'utf8', windowsHide: true });
  } catch {
    // 未运行
  }
}

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function shiftDays(iso, delta) {
  const d = new Date(`${iso}T00:00:00`);
  d.setDate(d.getDate() + delta);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function dateList(from, to) {
  const out = [];
  let cur = from;
  let guard = 0;
  while (cur <= to && guard++ < 400) {
    out.push(cur);
    cur = shiftDays(cur, 1);
  }
  return out;
}

function prevMonth(month) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(y, m - 2, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/** 该月最后一天（YYYY-MM-DD） */
function lastDayOf(month) {
  const [y, m] = month.split('-').map(Number);
  const total = new Date(y, m, 0).getDate();
  return `${month}-${String(total).padStart(2, '0')}`;
}

function daysOfMonth(month) {
  const [y, m] = month.split('-').map(Number);
  const total = new Date(y, m, 0).getDate();
  const now = new Date();
  const isCurrent = month === currentMonth();
  const last = isCurrent ? now.getDate() : total;
  const days = [];
  for (let d = 1; d <= last; d++) {
    days.push(`${month}-${String(d).padStart(2, '0')}`);
  }
  return days;
}

/** 原币双列 → CNY 汇总。精确（协议价/credit 折算）与估算（公开价/占位价）分列。 */
function foldCost(rows, settings) {
  const fx = Number(settings.fxUsdToCny) || 7.1;
  const out = { exactCny: 0, estimatedCny: 0, unpricedEvents: 0, credit: 0, byProvider: {} };
  for (const r of rows) {
    const cny = Number(r.cost_cny || 0) + Number(r.cost_usd || 0) * fx;
    const p = (out.byProvider[r.provider] ||= { exactCny: 0, estimatedCny: 0, unpricedEvents: 0, credit: 0, events: 0 });
    if (Number(r.cost_estimated) === 0) {
      out.exactCny += cny;
      p.exactCny += cny;
    } else {
      out.estimatedCny += cny;
      p.estimatedCny += cny;
    }
    out.unpricedEvents += Number(r.unpriced || 0);
    p.unpricedEvents += Number(r.unpriced || 0);
    out.credit += Number(r.credit || 0);
    p.credit += Number(r.credit || 0);
    p.events += Number(r.events || 0);
  }
  return out;
}

function daemonStatus() {
  try {
    const pid = Number(fs.readFileSync(path.join(DATA_DIR, 'daemon.pid'), 'utf8').trim());
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {
      alive = false;
    }
    let lastLine = '';
    try {
      const log = fs.readFileSync(path.join(DATA_DIR, 'daemon.log'), 'utf8');
      const lines = log.trim().split('\n');
      lastLine = lines[lines.length - 1] || '';
    } catch {
      // 无日志
    }
    return { running: alive, pid: alive ? pid : null, lastLine };
  } catch {
    return { running: false, pid: null, lastLine: '' };
  }
}

/**
 * 从 hourSeries 推导 hours（兼容旧字段结构 hour/events/tokens/provider/weekday）
 * v1.14.0：原先为 hours 单独跑一条 provider×星期×小时 的 GROUP BY（实测 52ms），
 * 而 hourSeries 已含同样的小时维度 → 直接推导，省一次全表扫。
 */
function hoursFromSeries(hourSeries) {
  const byHour = new Map();
  for (const h of hourSeries) {
    const cur = byHour.get(h.hour) || { hour: h.hour, events: 0, tokens: 0, providers: [] };
    cur.events += Number(h.events || 0);
    cur.tokens += Number(h.tokens || 0);
    for (const p of Object.keys(h.providers || {})) {
      if (!cur.providers.includes(p)) cur.providers.push(p);
    }
    byHour.set(h.hour, cur);
  }
  return [...byHour.values()].sort((a, b) => a.hour - b.hour);
}

// ── 缓存（v1.14.0）────────────────────────────────────────────
// 目的：/api/summary 实测 1.1–2.1s（DB 聚合 ~570ms + 适配器 detect ~280ms），
// 而数据由守护进程按分钟级同步刷新 → 短 TTL 缓存即可把重复加载压到接近 0。
//
// TTL 取值：前端每 60s 自动刷新一次总览 → 缓存 TTL 必须 > 60s，否则每次自动刷新都穿透缓存（等于没加）。
// 数据本身由守护进程每 15 分钟同步一次，同步后 syncStamp() 会自动作废缓存 → TTL 可以开得很长（10 分钟），
// 命中率从 39% 提升到接近 100%。改价格表/设置/手动同步/重算/导入另有主动失效钩子兜底，不会读到脏数据。
const DETECT_TTL = 300_000;
const SUMMARY_TTL = 600_000;
const detectCache = new TtlCache(DETECT_TTL);
const summaryCache = new TtlCache(SUMMARY_TTL);
const rangeCache = new TtlCache(SUMMARY_TTL);
const pricesCache = new TtlCache(SUMMARY_TTL);

function invalidateCaches() {
  summaryCache.invalidate();
  rangeCache.invalidate();
  detectCache.invalidate();
  pricesCache.invalidate();
}

/**
 * 守护进程入库后会写 last-sync.json → 用它的 ts 当"数据版本号"。
 * 版本变了 → 缓存作废（否则新同步的数据要等 TTL 到期才可见）。
 */
let lastSyncStamp = null;
function syncStamp() {
  try {
    const st = fs.statSync(path.join(DATA_DIR, 'last-sync.json')).mtimeMs;
    if (st !== lastSyncStamp) {
      lastSyncStamp = st;
      invalidateCaches();
    }
  } catch {
    // 报告文件不存在（还没同步过）→ 忽略
  }
  return lastSyncStamp;
}

/**
 * 适配器检测结果（带 TTL 缓存 + 轻量模式）
 * detectLite 只判"有没有数据"，不遍历全树（82ms → 0.7ms/个）；UI 状态卡不需要精确文件数。
 */
function detectAdapters() {
  return detectCache.fetch('all', () => ADAPTERS.map((a) => {
    const det = typeof a.detectLite === 'function' ? a.detectLite() : a.detect();
    return { adapter: a, det };
  }));
}

function buildSummary(db, month) {
  const months = listMonths(db);
  const active = month || months[0]?.month || currentMonth();
  const like = `${active}%`;
  const { settings } = loadPricing();

  const totals = monthTotals(db, like);
  const promptTokens = totals.input_fresh + totals.cache_read;
  totals.cache_hit = promptTokens > 0 ? totals.cache_read / promptTokens : 0;

  const cost = foldCost(costSplitRows(db, like), settings);
  const subsActive = (settings.subscriptions || []).filter(
    (s) => String(s.from) <= active && (!s.to || String(s.to) >= active),
  );
  const subsMonthly = subsActive.reduce((a, s) => a + Number(s.monthlyCny), 0);

  // 环比（v1.12.0）：本月在进行中 → 上月同期（同天数）；历史月 → 上月整月。
  // 跨月时"本月"只有 1 天，直接和上月整月比不公平 → 按同样天数取上月区间。
  const isCurrent = active === currentMonth();
  const [by, bm] = active.split('-').map(Number);
  const activeDim = new Date(by, bm, 0).getDate();
  const elapsed = isCurrent ? Math.min(new Date().getDate(), activeDim) : activeDim;
  const prevM = prevMonth(active);
  const [py, pm] = prevM.split('-').map(Number);
  const prevDim = new Date(py, pm, 0).getDate();
  const momTo = String(Math.min(elapsed, prevDim)).padStart(2, '0');
  const momFrom = `${prevM}-01`;
  const momLast = `${prevM}-${momTo}`;
  const momTotals = rangeTotals(db, momFrom, momLast);
  const momPrompt = Number(momTotals.input_fresh) + Number(momTotals.cache_read);
  momTotals.cache_hit = momPrompt > 0 ? Number(momTotals.cache_read) / momPrompt : 0;
  const momCost = foldCost(rangeCostSplit(db, momFrom, momLast), settings);
  const momSubsMonthly = (settings.subscriptions || [])
    .filter((s) => String(s.from) <= prevM && (!s.to || String(s.to) >= prevM))
    .reduce((a, s) => a + Number(s.monthlyCny), 0);
  const mom = {
    label: isCurrent ? '上月同期' : '上月',
    from: momFrom,
    to: momLast,
    days: Number(momTotals.active_days) || 0,
    totals: momTotals,
    cost: momCost,
    subscriptionMonthlyCny: momSubsMonthly,
  };
  let budget = null;
  const budgetCny = Number(settings.budgetCny) > 0 ? Number(settings.budgetCny) : null;
  if (budgetCny) {
    const spent = cost.exactCny + cost.estimatedCny + subsMonthly;
    const [by, bm] = active.split('-').map(Number);
    const dim = new Date(by, bm, 0).getDate();
    const elapsed = active === currentMonth() ? new Date().getDate() : dim;
    const expected = (budgetCny * elapsed) / dim;
    budget = {
      monthlyCny: budgetCny,
      spentCny: spent,
      expectedCny: expected,
      over: spent > budgetCny,
      paceOver: spent > expected * 1.15,
    };
  }

  const hourSeriesFolded = foldHourSeries(hourSeries(db, like), settings);

  return {
    month: active,
    months,
    overall: overallTotals(db),
    totals,
    mom,                       // 环比用（v1.12.0 起前端只用 mom，不再需要 prev 整月聚合）
    days: daysOfMonth(active),
    series: providerDaySeries(db, like),
    // hours 从 hourSeries 推导（原先单独跑一条 provider×星期×小时 的 GROUP BY，
    // 实测 52ms 且前端从未消费 → 不再重复扫表）
    hours: hoursFromSeries(hourSeriesFolded),
    hourSeries: hourSeriesFolded,
    projects: foldProjects(projectTotals(db, `${active}-01`, lastDayOf(active)), settings),
    providers: providerDayTotals(db, like),
    models: modelTotals(db, like, 30),
    sessions: sessionTotals(db, like, 8),
    imports: listImportBatches(db, 12),
    cost,
    costSeries: foldDayCost(dayCostSplit(db, like), settings),
    subscriptions: settings.subscriptions || [],
    subscriptionActive: subsActive,
    subscriptionMonthlyCny: subsMonthly,
    budget,
    unpriced: unpricedModels(db, like),
    settings,
    widget: { ...(settings.widget || DEFAULT_WIDGET), running: widgetRunning() },
    daemon: daemonStatus(),
    lastSync: readLastSync(),
    adapters: detectAdapters().map(({ adapter, det }) => ({
      id: adapter.id, name: adapter.name, found: det.found, detail: det.detail,
    })),
    dbPath: DB_PATH,
    generatedAt: Date.now(),
  };
}

/** 每日费用 → { day, exactCny, estimatedCny } */
function foldDayCost(rows, settings) {
  const fx = Number(settings.fxUsdToCny) || 7.1;
  const byDay = new Map();
  for (const r of rows) {
    const d = byDay.get(r.day) || { day: r.day, exactCny: 0, estimatedCny: 0 };
    const cny = Number(r.cost_cny || 0) + Number(r.cost_usd || 0) * fx;
    if (Number(r.cost_estimated) === 0) d.exactCny += cny;
    else d.estimatedCny += cny;
    byDay.set(r.day, d);
  }
  return [...byDay.values()];
}

/**
 * 24 小时消耗（v1.10.0）：DB 的 hour×provider×cost_estimated 行 → 按小时聚成 24 条。
 * 每条带 token 四分 + 精确/估算费用两分，供前端堆叠柱状图切换 token/费用两种模式。
 */
function foldHourSeries(rows, settings) {
  const fx = Number(settings.fxUsdToCny) || 7.1;
  const byHour = new Map();
  for (const r of rows) {
    const h = Number(r.hour);
    const d = byHour.get(h) || {
      hour: h, events: 0, tokens: 0,
      input_fresh: 0, cache_read: 0, cache_write: 0, output: 0,
      exactCny: 0, estimatedCny: 0, providers: {},
    };
    d.events += Number(r.events || 0);
    d.tokens += Number(r.tokens || 0);
    for (const k of ['input_fresh', 'cache_read', 'cache_write', 'output']) {
      d[k] += Number(r[k] || 0);
    }
    const cny = Number(r.cost_cny || 0) + Number(r.cost_usd || 0) * fx;
    if (Number(r.cost_estimated) === 0) d.exactCny += cny;
    else d.estimatedCny += cny;
    // 按工具细分（保留"按工具筛选"能力）
    const p = (d.providers[r.provider] ||= {
      events: 0, tokens: 0,
      input_fresh: 0, cache_read: 0, cache_write: 0, output: 0,
    });
    p.events += Number(r.events || 0);
    p.tokens += Number(r.tokens || 0);
    for (const k of ['input_fresh', 'cache_read', 'cache_write', 'output']) {
      p[k] += Number(r[k] || 0);
    }
    byHour.set(h, d);
  }
  // 补齐 0–23 点，缺失的小时补零值（前端直接按下标索引）
  const out = [];
  for (let h = 0; h < 24; h++) {
    out.push(byHour.get(h) || {
      hour: h, events: 0, tokens: 0,
      input_fresh: 0, cache_read: 0, cache_write: 0, output: 0,
      exactCny: 0, estimatedCny: 0, providers: {},
    });
  }
  return out;
}

/**
 * 按项目聚合折叠（v1.13.0）：DB 的 (project_path, provider) 行 → 按分类归并
 * · kind=project  真实工作目录（参与项目排名）
 * · kind=home     用户主目录
 * · kind=other    会话/临时/工具内部目录（折叠，不进项目排名）
 * · kind=nopath   provider 未记录路径
 * 各档位之和 = 全量，卡片数字与总览对得上。
 */
function foldProjects(rows, settings) {
  const fx = Number(settings.fxUsdToCny) || 7.1;
  const byKey = new Map();
  for (const r of rows) {
    const c = classifyPath(r.project_path, HOME);
    const label = c.kind === KIND_PROJECT ? displayPath(r.project_path, HOME) : c.label;
    let g = byKey.get(c.key);
    if (!g) {
      g = {
        key: c.key, label, kind: c.kind, events: 0, tokens: 0,
        input_fresh: 0, cache_read: 0, cache_write: 0, output: 0,
        costCny: 0, credit: 0, providers: new Map(),
      };
      byKey.set(c.key, g);
    }
    g.events += Number(r.events || 0);
    g.tokens += Number(r.tokens || 0);
    for (const k of ['input_fresh', 'cache_read', 'cache_write', 'output']) g[k] += Number(r[k] || 0);
    g.costCny += Number(r.cost_cny || 0) + Number(r.cost_usd || 0) * fx;
    g.credit += Number(r.credit || 0);
    const pv = g.providers.get(r.provider) || { provider: r.provider, events: 0, tokens: 0 };
    pv.events += Number(r.events || 0);
    pv.tokens += Number(r.tokens || 0);
    g.providers.set(r.provider, pv);
  }
  const out = [...byKey.values()].map((g) => ({
    key: g.key,
    label: g.label,
    kind: g.kind,
    events: g.events,
    tokens: g.tokens,
    input_fresh: g.input_fresh,
    cache_read: g.cache_read,
    cache_write: g.cache_write,
    output: g.output,
    costCny: g.costCny,
    credit: g.credit,
    providers: [...g.providers.values()].sort((a, b) => b.tokens - a.tokens),
  }));
  out.sort((a, b) => b.tokens - a.tokens);
  return out;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 8e6) req.destroy();
    });
    req.on('end', () => resolve(data));
    req.on('error', () => resolve(''));
  });
}

// 二进制 body（zip 恢复用）：字符串拼接会毁字节，必须 Buffer.concat
function readRaw(req, limit = 300e6) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    req.on('data', (c) => {
      len += c.length;
      if (len > limit) {
        req.destroy();
        reject(new Error('body 超限'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function csvEscape(v) {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function sendCsv(res, filename, head, rows) {
  const body = rows.map((r) => r.map(csvEscape).join(',')).join('\n');
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store',
  });
  res.end('﻿' + head.join(',') + '\n' + body);
}

function validatePriceEntry(e) {
  if (!e || typeof e !== 'object') return '条目必须是对象';
  if (!e.id || typeof e.id !== 'string') return '缺少 id';
  if (!e.match || typeof e.match !== 'string') return '缺少 match 正则';
  try {
    new RegExp(e.match, 'i');
  } catch {
    return `match 正则非法: ${e.match}`;
  }
  const cur = String(e.currency || '').toUpperCase();
  if (cur !== 'CNY' && cur !== 'USD') return 'currency 必须是 CNY 或 USD';
  for (const k of ['input', 'output']) {
    if (!(Number(e[k]) >= 0)) return `${k} 必须是非负数字`;
  }
  for (const k of ['cacheRead', 'cacheWrite']) {
    if (e[k] != null && !(Number(e[k]) >= 0)) return `${k} 必须是非负数字或留空`;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(e.effectiveFrom || ''))) return 'effectiveFrom 需要 YYYY-MM-DD';
  if (e.effectiveTo != null && e.effectiveTo !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(String(e.effectiveTo))) {
    return 'effectiveTo 需要 YYYY-MM-DD 或留空';
  }
  if (!['contract', 'official', 'placeholder'].includes(e.confidence)) {
    return 'confidence 必须是 contract / official / placeholder';
  }
  return null;
}

function handle(req, res, db) {
  const url = new URL(req.url, 'http://127.0.0.1');

  if (url.pathname === '/api/restart' && req.method === 'POST') {
    sendJson(res, 200, { ok: true, restarting: true });
    setTimeout(() => {
      spawn(
        process.execPath,
        [path.join(HERE, 'index.mjs'), 'web', '--port', String(process.env.TOKEN_DASHBOARD_PORT || 7789), '--no-open', '--no-sync'],
        { detached: true, stdio: 'ignore', windowsHide: true, cwd: path.join(HERE, '..') },
      ).unref();
      process.exit(0);
    }, 250);
    return;
  }

  if (url.pathname === '/mini' || url.pathname === '/mini.html') {
    try {
      const html = fs.readFileSync(path.join(HERE, 'web', 'mini.html'));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`读取小窗页面失败: ${err.message}`);
    }
    return;
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    try {
      const html = fs.readFileSync(INDEX_HTML);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`读取页面失败: ${err.message}`);
    }
    return;
  }

  if (url.pathname === '/api/summary') {
    const month = url.searchParams.get('month') || undefined;
    // 按月份键缓存（v1.14.0）：重复加载总览不再重扫目录 + 重跑聚合
    syncStamp();                        // 守护进程入库后自动作废缓存
    const key = month || 'auto';
    const payload = summaryCache.fetch(key, () => buildSummary(db, month));
    sendJson(res, 200, payload);
    return;
  }

  if (url.pathname === '/api/import/template') {
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="token-import-template.csv"',
      'Cache-Control': 'no-store',
    });
    res.end('﻿' + csvTemplate());
    return;
  }

  if (url.pathname === '/api/import' && req.method === 'POST') {
    readBody(req).then((body) => {
      try {
        const payload = JSON.parse(body || '{}');
        const text = String(payload.text || '');
        if (!text.trim()) {
          sendJson(res, 400, { error: '文件内容为空' });
          return;
        }
        const provider = payload.provider ? String(payload.provider) : undefined;
        const { settings } = loadPricing();
        const { events, errors, parsed, skipped } = parseImport(text, {
          file: payload.name || 'web-upload',
          provider,
          usdCnyRate: settings.fxUsdToCny,
        });

        if (payload.dry) {
          sendJson(res, 200, { dry: true, parsed, skipped, events: events.length, errors });
          return;
        }

        const batchId = createImportBatch(db, {
          fileName: payload.name || 'web-upload',
          provider: provider || '',
          parsed,
          skipped,
        });
        const inserted = insertEvents(db, events, batchId);
        finishImportBatch(db, batchId, inserted);
        invalidateCaches();          // 导入了新事件 → 缓存作废

        sendJson(res, 200, {
          dry: false,
          batchId,
          parsed,
          skipped,
          inserted,
          duplicates: events.length - inserted,
          errors,
        });
      } catch (err) {
        sendJson(res, 500, { error: String(err?.message || err) });
      }
    });
    return;
  }

  if (url.pathname === '/api/imports') {
    sendJson(res, 200, { batches: listImportBatches(db, 12) });
    return;
  }

  if (url.pathname === '/api/import/undo' && req.method === 'POST') {
    readBody(req).then((body) => {
      try {
        const payload = JSON.parse(body || '{}');
        const id = Number(payload.id);
        if (!Number.isInteger(id) || id <= 0) {
          sendJson(res, 400, { error: '缺少有效的批次 ID' });
          return;
        }
        const result = undoImportBatch(db, id);
        if (!result) {
          sendJson(res, 404, { error: `批次 #${id} 不存在` });
          return;
        }
        invalidateCaches();          // 撤销导入 → 缓存作废
        sendJson(res, 200, { id, deleted: result.deleted });
      } catch (err) {
        sendJson(res, 500, { error: String(err?.message || err) });
      }
    });
    return;
  }

  if (url.pathname === '/api/status') {
    sendJson(res, 200, {
      dbPath: DB_PATH,
      adapters: detectAdapters().map(({ adapter, det }) => ({
        id: adapter.id, name: adapter.name, found: det.found, detail: det.detail,
      })),
    });
    return;
  }

  if (url.pathname === '/api/health') {
    const health = providerHealth(db);
    sendJson(res, 200, {
      daemon: daemonStatus(),
      providers: health,
      adapters: detectAdapters().map(({ adapter, det }) => ({
        id: adapter.id, name: adapter.name, found: det.found, detail: det.detail,
      })),
    });
    return;
  }

  // 缓存状态（v1.14.0）：排查"加载慢"用
  if (url.pathname === '/api/cache') {
    sendJson(res, 200, {
      summary: { ...summaryCache.stats(), ttlMs: SUMMARY_TTL },
      range: { ...rangeCache.stats(), ttlMs: SUMMARY_TTL },
      detect: { ...detectCache.stats(), ttlMs: DETECT_TTL },
    });
    return;
  }

  if (url.pathname === '/api/sync' && req.method === 'POST') {
    readBody(req).then(() => {
      try {
        const cursor = loadCursor();
        const out = runSync(db, ADAPTERS, cursor);
        saveCursor(cursor);
        invalidateCaches();          // 新入库 → 缓存作废
        sendJson(res, 200, out);
      } catch (err) {
        sendJson(res, 500, { error: String(err?.message || err) });
      }
    });
    return;
  }

  // ---- 价格表 ----
  if (url.pathname === '/api/prices' && req.method === 'GET') {
    // v1.14.0：缓存（实测 298ms → ~5ms；价格表页常开）
    const payload = pricesCache.fetch('all', () => {
      const { defaults, user, entries, settings } = loadPricing(true);
      return {
        defaults,
        user,
        settings,
        effective: entries.map(({ re, ...rest }) => rest),
        models: distinctModels(db),
        // 未计价清单用范围内口径（范围外工具缺价属预期，不算欠价）
        modelsUnpricedScope: distinctModels(db, true),
      };
    });
    sendJson(res, 200, payload);
    return;
  }

  if (url.pathname === '/api/prices' && req.method === 'POST') {
    readBody(req).then((body) => {
      try {
        const payload = JSON.parse(body || '{}');
        if (Array.isArray(payload.userEntries)) {
          for (const e of payload.userEntries) {
            const err = validatePriceEntry(e);
            if (err) {
              sendJson(res, 400, { error: `价格条目 ${e?.id || '?'}: ${err}` });
              return;
            }
          }
          saveUserPrices(payload.userEntries);
          invalidateCaches();          // 价格表变了 → 缓存作废
        }
        if (payload.settings && typeof payload.settings === 'object') {
          const patch = {};
          if (payload.settings.fxUsdToCny != null) {
            const fx = Number(payload.settings.fxUsdToCny);
            if (!(fx > 0)) {
              sendJson(res, 400, { error: '汇率必须是正数' });
              return;
            }
            patch.fxUsdToCny = fx;
            patch.fxDate = new Date().toISOString().slice(0, 10);
          }
          if (payload.settings.creditToCny !== undefined) {
            const c = payload.settings.creditToCny;
            patch.creditToCny = c == null || c === '' ? null : Number(c);
            if (patch.creditToCny != null && !(patch.creditToCny > 0)) {
              sendJson(res, 400, { error: 'credit 折算系数必须是正数或留空' });
              return;
            }
          }
          if (payload.settings.budgetCny !== undefined) {
            const b = payload.settings.budgetCny;
            patch.budgetCny = b == null || b === '' ? null : Number(b);
            if (patch.budgetCny != null && !(patch.budgetCny > 0)) {
              sendJson(res, 400, { error: '月预算必须是正数或留空' });
              return;
            }
          }
          if (Array.isArray(payload.settings.subscriptions)) {
            for (const s of payload.settings.subscriptions) {
              if (!s || !s.id || !s.name || !(Number(s.monthlyCny) >= 0)) {
                sendJson(res, 400, { error: '订阅条目需要 id / name / 非负月费（免费档=0）' });
                return;
              }
              // 客户端编码错误（如 GBK body）会产生 U+FFFD 替换符，拒收防脏数据入库
              if (/\uFFFD/.test(`${s.name}${s.note || ''}`)) {
                sendJson(res, 400, { error: '订阅条目含无效编码字符（U+FFFD），请检查请求体编码是否为 UTF-8' });
                return;
              }
              if (!/^\d{4}-\d{2}$/.test(String(s.from || ''))) {
                sendJson(res, 400, { error: '订阅起始月需要 YYYY-MM' });
                return;
              }
              if (s.to != null && s.to !== '' && !/^\d{4}-\d{2}$/.test(String(s.to))) {
                sendJson(res, 400, { error: '订阅结束月需要 YYYY-MM 或留空' });
                return;
              }
              if (s.covers != null && (!Array.isArray(s.covers) || s.covers.some((x) => typeof x !== 'string'))) {
                sendJson(res, 400, { error: 'covers 必须是 provider id 字符串数组' });
                return;
              }
              if (s.includedCredits != null && !(Number(s.includedCredits) >= 0)) {
                sendJson(res, 400, { error: '月含额 credits 必须是非负数字或留空' });
                return;
              }
            }
            patch.subscriptions = payload.settings.subscriptions;
          }
          saveSettings(patch);
          invalidateCaches();          // 汇率/订阅/预算变了 → 缓存作废
        }
        const stats = repriceAll(db);
        sendJson(res, 200, { ok: true, reprice: stats, settings: loadPricing(true).settings });
      } catch (err) {
        sendJson(res, 500, { error: String(err?.message || err) });
      }
    });
    return;
  }

  if (url.pathname === '/api/reprice' && req.method === 'POST') {
    readBody(req).then(() => {
      try {
        const stats = repriceAll(db);
        invalidateCaches();          // 费用重算 → 缓存作废
        sendJson(res, 200, stats);
      } catch (err) {
        sendJson(res, 500, { error: String(err?.message || err) });
      }
    });
    return;
  }

  // ---- 明细 ----
  if (url.pathname === '/api/model') {
    const model = url.searchParams.get('model');
    if (!model) {
      sendJson(res, 400, { error: '缺少 model 参数' });
      return;
    }
    const month = url.searchParams.get('month') || currentMonth();
    const like = `${month}%`;
    const { settings } = loadPricing();
    const fx = Number(settings.fxUsdToCny) || 7.1;
    const totals = modelTotalsOne(db, model, like);
    const days = modelDaySeries(db, model, like).map((d) => {
      const prompt = Number(d.input_fresh) + Number(d.cache_read);
      return { ...d, hit: prompt > 0 ? Number(d.cache_read) / prompt : 0 };
    });
    let exact = 0;
    let estimated = 0;
    for (const r of modelCostSplit(db, model, like)) {
      const cny = Number(r.cost_cny) + Number(r.cost_usd) * fx;
      if (Number(r.cost_estimated) === 0) exact += cny;
      else estimated += cny;
    }
    sendJson(res, 200, {
      model,
      month,
      totals,
      days,
      cost: { exactCny: exact, estimatedCny: estimated },
      sessions: modelSessions(db, model, like, 10),
      settings,
    });
    return;
  }

  if (url.pathname === '/api/events') {
    const q = {
      provider: url.searchParams.get('provider') || undefined,
      model: url.searchParams.get('model') || undefined,
      day: url.searchParams.get('day') || undefined,
      limit: Math.min(Number(url.searchParams.get('limit')) || 50, 500),
      offset: Number(url.searchParams.get('offset')) || 0,
    };
    sendJson(res, 200, eventsPage(db, q));
    return;
  }

  if (url.pathname === '/api/events.csv') {
    const q = {
      provider: url.searchParams.get('provider') || undefined,
      model: url.searchParams.get('model') || undefined,
      day: url.searchParams.get('day') || undefined,
      limit: 100000,
      offset: 0,
    };
    const { rows } = eventsPage(db, q);
    const { settings } = loadPricing();
    const head = [
      'ts', 'day', 'provider', 'model', 'input_fresh', 'output', 'cache_read', 'cache_write',
      'total_tokens', 'credit', 'cost_usd', 'cost_cny', 'cost_cny_display', 'price_confidence',
      'session_id', 'project_path',
    ];
    const body = rows.map((r) => [
      new Date(r.ts).toISOString(), r.day, r.provider, r.model,
      r.input_fresh, r.output, r.cache_read, r.cache_write, r.total_tokens,
      r.credit, r.cost_usd, r.cost_cny,
      toCny(r.cost_usd, r.cost_cny, settings)?.toFixed(6) ?? '',
      r.price_confidence ?? 'unpriced', r.session_id, r.project_path,
    ]);
    sendCsv(res, 'token-events.csv', head, body);
    return;
  }

  if (url.pathname === '/api/session') {
    const id = url.searchParams.get('id');
    if (!id) {
      sendJson(res, 400, { error: '缺少会话 ID' });
      return;
    }
    const rows = sessionDetail(db, id);
    if (!rows.length) {
      sendJson(res, 404, { error: '未找到该会话' });
      return;
    }
    const { settings } = loadPricing();
    const totals = rows.reduce(
      (acc, r) => {
        acc.events += Number(r.events) || 0;
        acc.tokens += Number(r.tokens) || 0;
        acc.credit += Number(r.credit) || 0;
        acc.costCny += Number(r.cost_cny || 0) + Number(r.cost_usd || 0) * Number(settings.fxUsdToCny || 7.1);
        return acc;
      },
      { events: 0, tokens: 0, credit: 0, costCny: 0 },
    );
    sendJson(res, 200, {
      id,
      provider: rows[0].provider,
      project: rows[0].project_path,
      rows,
      totals,
    });
    return;
  }

  if (url.pathname === '/api/export.csv') {
    const month = url.searchParams.get('month') || currentMonth();
    const rows = exportRows(db, `${month}%`);
    const { settings } = loadPricing();
    const head = [
      'date', 'provider', 'model', 'events', 'input_fresh', 'output',
      'cache_read', 'cache_write', 'total_tokens', 'credit', 'cost_usd', 'cost_cny', 'cost_cny_display',
    ];
    const body = rows.map((r) => [
      r.day, r.provider, r.model, r.events, r.input_fresh, r.output,
      r.cache_read, r.cache_write, r.tokens, r.credit, r.cost_usd, r.cost_cny,
      (Number(r.cost_cny || 0) + Number(r.cost_usd || 0) * Number(settings.fxUsdToCny || 7.1)).toFixed(6),
    ]);
    sendCsv(res, `token-report-${month}.csv`, head, body);
    return;
  }

  if (url.pathname === '/api/day') {
    const date = url.searchParams.get('date') || todayIso();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      sendJson(res, 400, { error: 'date 需要 YYYY-MM-DD' });
      return;
    }
    const { settings } = loadPricing();
    sendJson(res, 200, {
      date,
      totals: dayTotalsFor(db, date),
      providers: dayByProvider(db, date),
      hours: dayByHour(db, date),
      models: dayByModel(db, date),
      cost: foldCost(dayCostRows(db, date), settings),
      settings,
    });
    return;
  }

  if (url.pathname === '/api/range') {
    const to = url.searchParams.get('to') || todayIso();
    const from = url.searchParams.get('from') || shiftDays(to, -6);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
      sendJson(res, 400, { error: 'from/to 需要 YYYY-MM-DD 且 from <= to' });
      return;
    }
    const { settings } = loadPricing();
    const days = dateList(from, to);
    syncStamp();                        // 守护进程入库后自动作废缓存
    const payload = rangeCache.fetch(`${from}~${to}`, () => ({
      label: `${from} ~ ${to}`,
      from,
      to,
      totals: rangeTotals(db, from, to),
      days,
      series: rangeSeries(db, from, to),
      hourSeries: foldHourSeries(hourSeriesRange(db, from, to), settings),
      projects: foldProjects(projectTotals(db, from, to), settings),
      providers: rangeProviders(db, from, to),
      models: rangeModels(db, from, to, 20),
      unpriced: rangeUnpriced(db, from, to),
      cost: foldCost(rangeCostSplit(db, from, to), settings),
      costSeries: foldDayCost(rangeCostByDay(db, from, to), settings),
      settings,
      generatedAt: Date.now(),
    }));
    sendJson(res, 200, payload);
    return;
  }

  if (url.pathname === '/api/widget' && req.method === 'POST') {
    readBody(req)
      .then((body) => {
        const payload = JSON.parse(body || '{}');
        const cur = { ...DEFAULT_WIDGET, ...(loadPricing().settings.widget || {}) };
        const next = { ...cur };
        if (payload.enabled != null) next.enabled = Boolean(payload.enabled);
        if (payload.topmost != null) next.topmost = Boolean(payload.topmost);
        if (payload.size != null) {
          if (!['small', 'medium', 'large'].includes(payload.size)) {
            sendJson(res, 400, { error: 'size 必须是 small / medium / large' });
            return;
          }
          next.size = payload.size;
        }
        // 挂件位置（拖动后上报）：posX/posY 为 null 时恢复"贴右上角"
        // 注意：拖动上报【不】动 posSeq —— 否则其它挂件实例会被一起拽走；
        // posSeq 只在"复位位置"（posX/posY 置空）时 +1，作为全实例重新贴右上角的信号。
        if ('posX' in payload || 'posY' in payload) {
          const px = Number(payload.posX);
          const py = Number(payload.posY);
          const reset = payload.posX == null || payload.posY == null || !Number.isFinite(px) || !Number.isFinite(py);
          if (reset) {
            next.posX = null;
            next.posY = null;
            next.posSeq = (Number(cur.posSeq) || 0) + 1;   // 复位 → 全实例回右上角
          } else {
            next.posX = Math.round(px);
            next.posY = Math.round(py);
          }
        }
        saveSettings({ widget: next });
        invalidateCaches();          // 挂件设置变了 → 缓存作废（summary 里有 widget 状态）
        // 生效：关 → 结束挂件进程；开 → 未运行则拉起（设置会由挂件轮询 mini.txt 自应用）
        if (next.enabled && !widgetRunning()) startWidget();
        if (!next.enabled) stopWidget();
        sendJson(res, 200, { ok: true, widget: next, running: widgetRunning() });
      })
      .catch((err) => sendJson(res, 400, { error: String(err?.message || err) }));
    return;
  }

  if (url.pathname === '/api/widget') {
    const w = loadPricing().settings.widget || DEFAULT_WIDGET;
    sendJson(res, 200, { widget: w, running: widgetRunning() });
    return;
  }

  if (url.pathname === '/api/mini.txt') {
    // 挂件用纯文本载荷（key=value），避免 .NET Framework 侧解析 JSON
    const now = Date.now();
    let payload = miniCache && now - miniCache.at < 15000 ? miniCache.payload : null;
    const widget = loadPricing().settings.widget || DEFAULT_WIDGET;
    if (!payload) {
      const { settings } = loadPricing();
      const today = todayIso();
      const yesterday = shiftDays(today, -1);
      const t = dayTotalsFor(db, today);
      const y = dayTotalsFor(db, yesterday);
      payload = {
        today,
        updatedAt: now,
        totals: t,
        yesterday: { totals: y },
        deltaPct: Number(y.tokens) > 0 ? (Number(t.tokens) - Number(y.tokens)) / Number(y.tokens) : null,
        hours: dayByHour(db, today),
        providers: dayByProvider(db, today).slice(0, 3),
        cost: foldCost(dayCostRows(db, today), settings),
        settings: { fxUsdToCny: settings.fxUsdToCny },
      };
      miniCache = { at: now, payload };
    }
    const t = payload.totals;
    const c = payload.cost;
    const lines = [
      'tokens=' + (Number(t.tokens) || 0),
      'input=' + (Number(t.input_fresh) || 0),
      'cache=' + (Number(t.cache_read) || 0),
      'write=' + (Number(t.cache_write) || 0),
      'output=' + (Number(t.output) || 0),
      'events=' + (Number(t.events) || 0),
      'delta=' + (payload.deltaPct == null ? '' : Number(payload.deltaPct)),
      'yest=' + (Number(payload.yesterday.tokens) || 0),
      'exact=' + (Number(c.exactCny) || 0),
      'est=' + (Number(c.estimatedCny) || 0),
      'date=' + payload.today,
      'time=' + new Date(payload.updatedAt).toTimeString().slice(0, 8),
      'enabled=' + (widget.enabled ? 1 : 0),
      'topmost=' + (widget.topmost ? 1 : 0),
      'size=' + widget.size,
      'posx=' + (widget.posX == null ? '' : widget.posX),
      'posy=' + (widget.posY == null ? '' : widget.posY),
      'posseq=' + (Number(widget.posSeq) || 0),
      'hours=' + payload.hours.map((h) => h.hour + ':' + h.tokens).join(','),
      'tools=' + payload.providers.map((x) => x.provider + ':' + x.tokens).join(','),
    ];
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(lines.join('\n'));
    return;
  }

  if (url.pathname === '/api/mini') {
    const now = Date.now();
    if (miniCache && now - miniCache.at < 30000) {
      sendJson(res, 200, miniCache.payload);
      return;
    }
    const { settings } = loadPricing();
    const today = todayIso();
    const yesterday = shiftDays(today, -1);
    const t = dayTotalsFor(db, today);
    const y = dayTotalsFor(db, yesterday);
    const payload = {
      today: today,
      updatedAt: now,
      totals: t,
      yesterday: { totals: y },
      deltaPct: Number(y.tokens) > 0 ? (Number(t.tokens) - Number(y.tokens)) / Number(y.tokens) : null,
      hours: dayByHour(db, today),
      providers: dayByProvider(db, today).slice(0, 3),
      cost: foldCost(dayCostRows(db, today), settings),
      settings: { fxUsdToCny: settings.fxUsdToCny },
    };
    miniCache = { at: now, payload };
    sendJson(res, 200, payload);
    return;
  }

  if (url.pathname === '/api/compare') {
    const month = url.searchParams.get('month') || currentMonth();
    const like = `${month}%`;
    const { settings } = loadPricing();
    const fx = Number(settings.fxUsdToCny) || 7.1;
    const wanted = (url.searchParams.get('models') || '').split(',').map((s) => s.trim()).filter(Boolean);
    let models = wanted;
    if (!models.length) {
      models = db.prepare(`
        SELECT model FROM usage_event WHERE day LIKE ?
        GROUP BY model ORDER BY SUM(total_tokens) DESC LIMIT 6
      `).all(like).map((r) => r.model);
    }
    const out = [];
    for (const model of models.slice(0, 12)) {
      const t = modelTotalsOne(db, model, like);
      if (!Number(t.events)) continue;
      let exact = 0, estimated = 0;
      for (const r of modelCostSplit(db, model, like)) {
        const cny = Number(r.cost_cny) + Number(r.cost_usd) * fx;
        if (Number(r.cost_estimated) === 0) exact += cny;
        else estimated += cny;
      }
      const providers = db.prepare(`
        SELECT DISTINCT provider FROM usage_event WHERE model = ? AND day LIKE ?
      `).all(model, like).map((r) => r.provider);
      const covered = providers.some((p) =>
        (settings.subscriptions || []).some((s) => (s.covers || []).includes(p) && String(s.from) <= month && (!s.to || String(s.to) >= month)));
      const prompt = Number(t.input_fresh) + Number(t.cache_read);
      const cost = exact + estimated;
      out.push({
        model,
        providers,
        covered,
        events: Number(t.events),
        tokens: Number(t.tokens),
        input_fresh: Number(t.input_fresh),
        cache_read: Number(t.cache_read),
        cache_write: Number(t.cache_write),
        output: Number(t.output),
        thinking: Number(t.thinking),
        credit: Number(t.credit),
        sessions: Number(t.sessions),
        hit: prompt > 0 ? Number(t.cache_read) / prompt : 0,
        thinkRatio: Number(t.output) > 0 ? Number(t.thinking) / Number(t.output) : 0,
        exactCny: exact,
        estimatedCny: estimated,
        perM: Number(t.tokens) > 0 ? (cost / Number(t.tokens)) * 1e6 : 0,
        days: modelDaySeries(db, model, like).map((d) => {
          const p = Number(d.input_fresh) + Number(d.cache_read);
          return { day: d.day, tokens: Number(d.tokens), hit: p > 0 ? Number(d.cache_read) / p : 0 };
        }),
      });
    }
    sendJson(res, 200, { month, models: out, settings });
    return;
  }

  if (url.pathname === '/api/report.md') {
    const month = url.searchParams.get('month');
    const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 7, 1), 92);
    let from, to, label;
    const today = new Date();
    const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (month && /^\d{4}-\d{2}$/.test(month)) {
      from = `${month}-01`;
      const [y, m] = month.split('-').map(Number);
      to = `${month}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
      label = `月报 ${month}`;
    } else {
      to = iso(today);
      from = iso(new Date(today.getTime() - (days - 1) * 86400e3));
      label = `周报（近 ${days} 天）`;
    }
    const md = buildReportMd(db, { from, to, label });
    res.writeHead(200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="token-ledger-${from}_${to}.md"`,
      'Cache-Control': 'no-store',
    });
    res.end(md);
    return;
  }

  if (url.pathname === '/api/backup') {
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      const entries = [];
      for (const name of ['usage.db', 'settings.json', 'prices.user.json', 'cursor.json']) {
        const p = path.join(DATA_DIR, name);
        if (fs.existsSync(p)) entries.push({ name, buf: fs.readFileSync(p) });
      }
      const zip = zipStore(entries);
      const d = new Date();
      const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="token-ledger-backup-${stamp}.zip"`,
        'Cache-Control': 'no-store',
      });
      res.end(zip);
    } catch (err) {
      sendJson(res, 500, { error: String(err?.message || err) });
    }
    return;
  }

  if (url.pathname === '/api/restore' && req.method === 'POST') {
    readRaw(req)
      .then((buf) => {
        let entries;
        try {
          entries = zipRead(buf);
        } catch (err) {
          sendJson(res, 400, { error: `备份包无效: ${err.message}` });
          return;
        }
        const allow = ['usage.db', 'settings.json', 'prices.user.json', 'cursor.json'];
        const names = entries.map((e) => e.name);
        if (!names.includes('usage.db') || names.some((n) => !allow.includes(n))) {
          sendJson(res, 400, { error: '备份包条目不在白名单（需含 usage.db）' });
          return;
        }
        const dbEntry = entries.find((e) => e.name === 'usage.db');
        if (dbEntry.buf.subarray(0, 15).toString('utf8') !== 'SQLite format 3') {
          sendJson(res, 400, { error: 'usage.db 不是有效 SQLite 文件' });
          return;
        }
        try {
          // 停守护 → 释放本进程句柄 → 留 pre-restore 副本 → 换文件 → 重开 → 恢复守护
          spawnSync(process.execPath, [path.join(HERE, 'index.mjs'), 'autostart', 'off'], { cwd: path.join(HERE, '..'), windowsHide: true });
          closeDb();
          for (const name of ['usage.db', 'settings.json']) {
            const p = path.join(DATA_DIR, name);
            if (fs.existsSync(p)) fs.copyFileSync(p, p + '.pre-restore');
          }
          for (const e of entries) fs.writeFileSync(path.join(DATA_DIR, e.name), e.buf);
          openDb();
          spawnSync(process.execPath, [path.join(HERE, 'index.mjs'), 'autostart', 'on'], { cwd: path.join(HERE, '..'), windowsHide: true });
          sendJson(res, 200, { ok: true, restored: names });
        } catch (err) {
          openDb();
          sendJson(res, 500, { error: `恢复失败（旧库副本在 *.pre-restore）: ${err.message}` });
        }
      })
      .catch((err) => sendJson(res, 400, { error: String(err.message || err) }));
    return;
  }

  if (url.pathname.startsWith('/icons/')) {
    const name = url.pathname.slice('/icons/'.length);
    if (!/^icon-(16|24|32|48|64|128|256)\.png$/.test(name)) {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      const buf = fs.readFileSync(path.join(HERE, 'web', 'icons', name));
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
      res.end(buf);
    } catch {
      res.writeHead(404);
      res.end();
    }
    return;
  }

  if (url.pathname === '/favicon.ico' || url.pathname === '/favicon-v2.ico') {
    // Edge app-mode 窗口的任务栏/标签图标取 favicon；伺服多尺寸品牌 ICO 保证清晰
    // favicon-v2.ico = URL 版本号绕 Edge 磁盘 Favicons 缓存（缓存按 URL 键控旧 16px 光栅）
    const icoPath = path.join(HERE, '..', 'desktop', 'token-ledger-v2.ico');
    try {
      const buf = fs.readFileSync(icoPath);
      res.writeHead(200, {
        'Content-Type': 'image/x-icon',
        'Cache-Control': 'public, max-age=3600',
      });
      res.end(buf);
    } catch {
      res.writeHead(204);
      res.end();
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

function openBrowser(url) {
  const cmd =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {
    // 打开失败不影响服务
  }
}

export function startServer({ port = 7788, open = true, syncOnStart = true } = {}) {
  const db = openDb();

  if (syncOnStart) {
    const cursor = loadCursor();
    const out = runSync(db, ADAPTERS, cursor);
    saveCursor(cursor);
    for (const r of out.results) {
      if (r.skipped) console.log(`- ${r.name}: 跳过（${r.detail}）`);
      else if (r.error) console.log(`! ${r.name}: ${r.error}`);
      else console.log(`+ ${r.name}: 新增 ${r.inserted} 条`);
    }
  }

  const server = http.createServer((req, res) => {
    try {
      handle(req, res, db);
    } catch (err) {
      sendJson(res, 500, { error: String(err?.message || err) });
    }
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`端口 ${port} 已被占用，换一个: token-dashboard web --port ${port + 1}`);
      process.exit(1);
    }
    throw err;
  });

  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}`;
    console.log(`\n仪表盘已启动: ${url}`);
    console.log(`数据库: ${DB_PATH}`);
    console.log('Ctrl+C 退出\n');
    if (open) openBrowser(url);
  });

  return server;
}