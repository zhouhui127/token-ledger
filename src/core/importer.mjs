import path from 'node:path';
import { sha1 } from './jsonl.mjs';
import { buildEvent } from '../adapters/base.mjs';

// 手动导入：CSV / JSON 两种输入，列名兼容中英文与常见别名。
const ALIASES = {
  date: ['date', 'day', '日期'],
  ts: ['timestamp', 'time', 'ts', 'datetime', '时间', '时间戳'],
  provider: ['provider', 'tool', '工具', '平台'],
  model: ['model', '模型'],
  input: ['input', 'input_tokens', 'prompt_tokens', '输入', '输入token', '新输入'],
  output: ['output', 'output_tokens', 'completion_tokens', '输出', '输出token'],
  cacheRead: [
    'cache_read',
    'cache_read_tokens',
    'cache_read_input_tokens',
    'cached_input_tokens',
    '缓存读',
  ],
  cacheWrite: [
    'cache_write',
    'cache_write_tokens',
    'cache_creation_input_tokens',
    '缓存写',
  ],
  total: ['total', 'total_tokens', '总token', '总计', '合计'],
  session: ['session', 'session_id', '会话', '会话id'],
  project: ['project', 'project_path', '项目', '项目路径'],
  cost: ['cost', 'cost_usd', '费用', '金额'],
  currency: ['currency', '币种', '货币'],
  credit: ['credit', '额度', '积分'],
  id: ['id', '唯一id', 'dedupe', 'dedupe_key'],
};

const PROVIDER_MAP = {
  trae: 'trae',
  traecn: 'trae',
  'trae cn': 'trae',
  traework: 'trae',
  'trae work': 'trae',
  doubao: 'doubao',
  豆包: 'doubao',
  cursor: 'cursor',
};

function normKey(k) {
  return String(k)
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '_');
}

function buildColumnMap(header) {
  const map = {};
  header.forEach((raw, idx) => {
    const k = normKey(raw);
    for (const [field, aliases] of Object.entries(ALIASES)) {
      if (map[field] != null) continue;
      if (aliases.some((a) => normKey(a) === k)) {
        map[field] = idx;
        break;
      }
    }
  });
  return map;
}

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const src = text.replace(/^\uFEFF/, '');

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch !== '\r') {
      field += ch;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => String(f).trim() !== ''));
}

function num(v) {
  if (v == null || v === '') return 0;
  const n = Number(String(v).replace(/[,\s]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function optNum(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function normProvider(v, fallback) {
  const raw = String(v || fallback || 'manual').trim();
  const key = raw.toLowerCase();
  if (PROVIDER_MAP[key]) return PROVIDER_MAP[key];
  if (PROVIDER_MAP[raw]) return PROVIDER_MAP[raw];
  return key.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '') || 'manual';
}

function parseTs(row, col) {
  if (col.ts != null) {
    const raw = String(row[col.ts] ?? '').trim();
    if (raw) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  const raw = col.date != null ? String(row[col.date] ?? '').trim() : '';
  if (!raw) return null;
  const m = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12).getTime();
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 把一行映射成 UsageEvent。provider 优先级：行内列 > --provider 参数。
 * 无原生唯一 ID 时用内容哈希 + 同文件内序号做幂等键，重复导入同一份文件不会重复计数。
 */
function rowToEvent(row, col, opts, occurrence) {
  const ts = parseTs(row, col);
  if (!ts) return { error: '缺少可解析的日期' };

  const provider = normProvider(col.provider != null ? row[col.provider] : '', opts.provider);
  const modelRaw = col.model != null ? String(row[col.model] ?? '').trim() : '';
  const inputFresh = num(col.input != null ? row[col.input] : 0);
  const output = num(col.output != null ? row[col.output] : 0);
  const cacheRead = num(col.cacheRead != null ? row[col.cacheRead] : 0);
  const cacheWrite = num(col.cacheWrite != null ? row[col.cacheWrite] : 0);
  const totalGiven = num(col.total != null ? row[col.total] : 0);
  const credit = optNum(col.credit != null ? row[col.credit] : null);
  const cost = optNum(col.cost != null ? row[col.cost] : null);

  const currencyRaw = col.currency != null ? String(row[col.currency] ?? '').trim() : '';
  const providerCurrency = provider === 'trae' || provider === 'doubao' ? 'CNY' : 'USD';
  const currency = /^(cny|rmb|¥|￥)$/i.test(currencyRaw)
    ? 'CNY'
    : /^(usd|\$)$/i.test(currencyRaw)
      ? 'USD'
      : providerCurrency;
  // 原币直存，不做 CNY→USD 有损换算；展示层再按汇率折算。
  const costUsd = cost == null || currency === 'CNY' ? undefined : cost;
  const costCny = cost == null || currency !== 'CNY' ? undefined : cost;

  if (!inputFresh && !output && !cacheRead && !cacheWrite && !totalGiven) {
    return { error: '没有 token 数值' };
  }

  const sessionId = col.session != null ? String(row[col.session] ?? '').trim() || null : null;
  const projectPath = col.project != null ? String(row[col.project] ?? '').trim() || null : null;
  const explicitId = col.id != null ? String(row[col.id] ?? '').trim() : '';

  const signature = [
    provider,
    ts,
    modelRaw.toLowerCase(),
    inputFresh,
    output,
    cacheRead,
    cacheWrite,
    sessionId || '',
  ].join('|');
  const dedupeKey = `${provider}:import:${explicitId || sha1(`${signature}#${occurrence}`)}`;

  return {
    event: buildEvent({
      provider,
      dedupeKey,
      ts,
      modelRaw,
      inputFresh,
      output,
      cacheRead,
      cacheWrite,
      totalTokens: Math.max(totalGiven, inputFresh + output + cacheRead + cacheWrite),
      credit,
      costUsd,
      costCny,
      costEstimated: cost == null ? 1 : 0,
      priceConfidence: cost == null ? null : 'contract',
      priceId: cost == null ? null : 'manual-import',
      sessionId,
      projectPath,
      source: opts.file ? `${path.basename(opts.file)}` : 'manual-import',
    }),
  };
}

export function parseImport(text, opts = {}) {
  const events = [];
  const errors = [];
  const seen = new Map();
  let parsed = 0;
  let skipped = 0;

  const push = (row, col, rowNo, explicitKey) => {
    const base = explicitKey || JSON.stringify(row);
    const occ = (seen.get(base) || 0) + 1;
    seen.set(base, occ);
    const out = rowToEvent(row, col, opts, occ);
    if (out.error) {
      skipped++;
      if (errors.length < 20) errors.push({ row: rowNo, reason: out.error });
      return;
    }
    parsed++;
    events.push(out.event);
  };

  const trimmed = String(text || '').trim();
  if (!trimmed) return { events, errors: [{ row: 0, reason: '文件为空' }], parsed, skipped };

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let data;
    try {
      data = JSON.parse(trimmed);
    } catch {
      return { events, errors: [{ row: 0, reason: 'JSON 解析失败' }], parsed, skipped };
    }
    const list = Array.isArray(data) ? data : Array.isArray(data.events) ? data.events : [];
    if (!list.length) return { events, errors: [{ row: 0, reason: 'JSON 里没有 events 数组' }], parsed, skipped };

    list.forEach((item, i) => {
      const col = {};
      Object.keys(item || {}).forEach((k) => {
        for (const [field, aliases] of Object.entries(ALIASES)) {
          if (col[field] != null) continue;
          if (aliases.some((a) => normKey(a) === normKey(k))) col[field] = k;
        }
      });
      push(item || {}, col, i + 1, item?.id || item?.dedupe_key);
    });
    return { events, errors, parsed, skipped };
  }

  const rows = parseCsv(trimmed);
  if (rows.length < 2) {
    return { events, errors: [{ row: 0, reason: 'CSV 至少需要表头和一行数据' }], parsed, skipped };
  }
  const header = rows[0];
  const col = buildColumnMap(header);
  if (col.date == null && col.ts == null) {
    return {
      events,
      errors: [{ row: 1, reason: '表头缺少日期列（date/day/日期 或 timestamp/时间）' }],
      parsed,
      skipped,
    };
  }

  rows.slice(1).forEach((cells, i) => {
    const row = {};
    header.forEach((h, idx) => {
      const v = cells[idx] ?? '';
      row[h] = v;
      row[idx] = v; // 列映射按下标取值，同时保留表头键名便于调试
    });
    push(row, col, i + 2, col.id != null ? String(row[header[col.id]] ?? '').trim() : '');
  });

  return { events, errors, parsed, skipped };
}

export function csvTemplate() {
  return [
    'date,provider,model,input_tokens,output_tokens,cache_read,cache_write,total_tokens,session_id,project,cost,currency,credit',
    '2026-11-24,trae,claude-sonnet-4.5,12000,3000,8000,0,23000,sess-001,D:\\project\\demo,1.50,CNY,',
    '2026-11-24,doubao,doubao-seed-1.6,8000,1500,0,0,9500,,聊天,0.80,CNY,',
    '2026-11-24,cursor,claude-opus-4.1,5000,900,2000,0,7900,composer-xxx,C:\\work,2.20,USD,',
    '',
  ].join('\n');
}
