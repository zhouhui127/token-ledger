// 价格表：内置默认 + 用户覆盖（~/.token-dashboard/prices.user.json）+ 设置（settings.json）。
// 每条价格带 effectiveFrom/effectiveTo，历史事件按事件发生日匹配价格版本，调价不回溯。
// 金额按原币存储：USD 价 → cost_usd，CNY 价 → cost_cny，展示层用固定汇率折 CNY，不做往返换算。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from './paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PATH = path.join(HERE, 'prices.default.json');
const USER_PATH = path.join(DATA_DIR, 'prices.user.json');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');

export const DEFAULT_SETTINGS = {
  fxUsdToCny: 7.1,
  fxDate: '2026-11-24',
  creditToCny: null, // WorkBuddy credit 单位待确认；设置后按此系数折 CNY
  // 订阅固定成本（订阅制模型无按量单价，月费单独列示，不混入 token 估算）
  subscriptions: [], // { id, name, monthlyCny, from: 'YYYY-MM', to: 'YYYY-MM'|null, note }
  // 桌面挂件：开关 / 置顶模式 / 尺寸 / 自定义位置（posX/posY 为 null 时贴右上角）
  // posSeq：位置变更序号（每次位置变化 +1）→ 挂件据此判断"要不要重新定位"，避免拖动后被旧值拉回
  widget: { enabled: true, topmost: true, size: 'small', posX: null, posY: null, posSeq: 0 },
};

let cached = null;

function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
}

function compile(entries) {
  const out = [];
  for (const e of entries) {
    try {
      out.push({ ...e, re: new RegExp(e.match, 'i') });
    } catch {
      // 非法正则的条目跳过，避免整表失效
    }
  }
  // 同模型多版本时，取生效日期最新且 <= 事件日的那条
  out.sort((a, b) => String(b.effectiveFrom).localeCompare(String(a.effectiveFrom)));
  return out;
}

export function loadPricing(force = false) {
  if (cached && !force) return cached;
  const defaults = readJson(DEFAULT_PATH, { entries: [] });
  const user = readJson(USER_PATH, { entries: [] });
  const userEntries = Array.isArray(user.entries) ? user.entries : [];
  const byId = new Map();
  for (const e of defaults.entries || []) byId.set(e.id, e);
  for (const e of userEntries) byId.set(e.id, e); // 同 id 用户覆盖内置
  const raw = readJson(SETTINGS_PATH, {});
  const settings = { ...DEFAULT_SETTINGS, ...raw };
  // widget 是嵌套对象：顶层浅合并会把默认的 posX/posY 冲掉，这里单独补齐
  settings.widget = { ...DEFAULT_SETTINGS.widget, ...(raw.widget || {}) };
  cached = {
    defaults: defaults.entries || [],
    user: userEntries,
    entries: compile([...byId.values()]),
    settings,
  };
  return cached;
}

export function saveUserPrices(entries) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(USER_PATH, JSON.stringify({ version: 1, entries }, null, 2));
  cached = null;
}

export function saveSettings(patch) {
  const cur = loadPricing().settings;
  const next = { ...cur, ...patch };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(next, null, 2));
  cached = null;
  return next;
}

export function matchPrice(model, day) {
  const { entries } = loadPricing();
  const d = day || '9999-12-31';
  for (const e of entries) {
    if (!e.re.test(model)) continue;
    if (String(e.effectiveFrom) > d) continue;
    if (e.effectiveTo && String(e.effectiveTo) <= d) continue;
    return e;
  }
  return null;
}

/**
 * 按事件日价格估算费用。返回原币金额（usd / cny 二选一）。
 * cacheWrite 单价缺失时按 input 价保守估算，并把该事件降级为「估算」。
 * 峰谷价：条目带 peakHours/peakInput/peakOutput 时按事件本地小时区分（如 DeepSeek）。
 */
export function estimateCost(model, u, day, ts) {
  const e = matchPrice(model, day);
  if (!e) return { priced: false, usd: null, cny: null, confidence: null, priceId: null, estimated: 1 };
  const hour = ts ? new Date(Number(ts)).getHours() : null;
  const peak =
    hour != null &&
    Array.isArray(e.peakHours) &&
    e.peakHours.some(([a, b]) => hour >= a && hour < b);
  const inPrice = peak && e.peakInput != null ? e.peakInput : e.input;
  const outPrice = peak && e.peakOutput != null ? e.peakOutput : e.output;
  const cwPrice = e.cacheWrite == null ? inPrice : e.cacheWrite;
  const degraded = Number(u.cacheWrite) > 0 && e.cacheWrite == null;
  const native =
    (Number(u.inputFresh) * inPrice +
      Number(u.output) * outPrice +
      Number(u.cacheRead) * (e.cacheRead == null ? inPrice : e.cacheRead) +
      Number(u.cacheWrite) * cwPrice) /
    1e6;
  const isCny = String(e.currency).toUpperCase() === 'CNY';
  return {
    priced: true,
    usd: isCny ? null : native,
    cny: isCny ? native : null,
    confidence: e.confidence || 'placeholder',
    priceId: e.id,
    estimated: e.confidence === 'placeholder' || degraded ? 1 : 0,
    note: degraded ? '缓存写单价缺失，按输入价估算' : e.note || '',
  };
}

/** 某 provider 在某日是否被生效订阅覆盖（covers 字段），返回订阅条目或 null。 */
export function coveringSubscription(provider, day) {
  const { settings } = loadPricing();
  const m = String(day || '9999-12').slice(0, 7);
  for (const s of settings.subscriptions || []) {
    if (!Array.isArray(s.covers) || !s.covers.includes(provider)) continue;
    if (String(s.from) > m) continue;
    if (s.to && String(s.to) < m) continue;
    return s;
  }
  return null;
}

/** 展示层折算：CNY 原生价直接用；USD 价按用户设定的固定汇率折。 */
export function toCny(costUsd, costCny, settings) {
  if (costCny != null) return Number(costCny);
  if (costUsd != null) return Number(costUsd) * Number(settings?.fxUsdToCny || DEFAULT_SETTINGS.fxUsdToCny);
  return null;
}