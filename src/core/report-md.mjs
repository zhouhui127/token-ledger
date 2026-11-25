// Markdown 周报/月报生成（零依赖，纯 SQL 聚合 + 字符串拼装）
import { loadPricing, toCny } from './pricing.mjs';
import { readLastSync } from './sync.mjs';

const fmtInt = (n) => Number(n || 0).toLocaleString('en-US');
const fmtTok = (n) => {
  n = Number(n || 0);
  if (n >= 1e8) return (n / 1e8).toFixed(2) + ' 亿';
  if (n >= 1e4) return (n / 1e4).toFixed(1) + ' 万';
  return fmtInt(n);
};
const fmtMoney = (n) => '¥' + Number(n || 0).toFixed(2);

export function buildReportMd(db, { from, to, label }) {
  const { settings } = loadPricing();
  const fx = Number(settings.fxUsdToCny) || 7.1;
  const range = [from, to];

  const totals = db.prepare(`
    SELECT COUNT(*) AS events,
           COALESCE(SUM(input_fresh),0) AS input_fresh,
           COALESCE(SUM(output),0) AS output,
           COALESCE(SUM(cache_read),0) AS cache_read,
           COALESCE(SUM(cache_write),0) AS cache_write,
           COALESCE(SUM(total_tokens),0) AS tokens,
           COALESCE(SUM(thinking),0) AS thinking,
           COALESCE(SUM(credit),0) AS credit,
           COUNT(DISTINCT day) AS active_days,
           COUNT(DISTINCT session_id) AS sessions
    FROM usage_event WHERE day BETWEEN ? AND ?
  `).get(...range);

  const costRows = db.prepare(`
    SELECT cost_estimated,
           COALESCE(SUM(cost_usd),0) AS usd, COALESCE(SUM(cost_cny),0) AS cny,
           SUM(CASE WHEN cost_usd IS NULL AND cost_cny IS NULL AND credit IS NULL
                    AND COALESCE(price_confidence,'') <> 'covered' THEN 1 ELSE 0 END) AS unpriced
    FROM usage_event WHERE day BETWEEN ? AND ? GROUP BY cost_estimated
  `).all(...range);
  let exact = 0, estimated = 0, unpriced = 0;
  for (const r of costRows) {
    const cny = Number(r.cny) + Number(r.usd) * fx;
    if (Number(r.cost_estimated) === 0) exact += cny;
    else estimated += cny;
    unpriced += Number(r.unpriced);
  }
  const subs = (settings.subscriptions || []).filter((s) => String(s.from) <= to.slice(0, 7) && (!s.to || String(s.to) >= from.slice(0, 7)));
  const subsCny = subs.reduce((a, s) => a + Number(s.monthlyCny), 0);

  const providers = db.prepare(`
    SELECT provider, COUNT(*) AS events, SUM(total_tokens) AS tokens,
           COALESCE(SUM(credit),0) AS credit,
           COALESCE(SUM(cost_usd),0) AS usd, COALESCE(SUM(cost_cny),0) AS cny
    FROM usage_event WHERE day BETWEEN ? AND ? GROUP BY provider ORDER BY tokens DESC
  `).all(...range);

  const models = db.prepare(`
    SELECT model, provider, COUNT(*) AS events, SUM(total_tokens) AS tokens,
           COALESCE(SUM(cost_usd),0) AS usd, COALESCE(SUM(cost_cny),0) AS cny
    FROM usage_event WHERE day BETWEEN ? AND ? GROUP BY model, provider ORDER BY tokens DESC LIMIT 8
  `).all(...range);

  const days = db.prepare(`
    SELECT day, COUNT(*) AS events, SUM(total_tokens) AS tokens,
           SUM(input_fresh) AS input_fresh, SUM(cache_read) AS cache_read, SUM(output) AS output
    FROM usage_event WHERE day BETWEEN ? AND ? GROUP BY day ORDER BY day
  `).all(...range);

  const unpricedModels = db.prepare(`
    SELECT model, provider, COUNT(*) AS events, SUM(total_tokens) AS tokens
    FROM usage_event
    WHERE day BETWEEN ? AND ? AND cost_usd IS NULL AND cost_cny IS NULL AND credit IS NULL
      AND COALESCE(price_confidence,'') <> 'covered'
    GROUP BY model, provider ORDER BY tokens DESC LIMIT 10
  `).all(...range);

  const prompt = Number(totals.input_fresh) + Number(totals.cache_read);
  const hit = prompt > 0 ? Number(totals.cache_read) / prompt : 0;
  const thinkRatio = Number(totals.output) > 0 ? Number(totals.thinking) / Number(totals.output) : 0;
  const ls = readLastSync();
  const errs = ls ? (ls.results || []).filter((r) => r.error) : [];
  const missing = ls ? (ls.results || []).reduce((a, r) => a + Number(r.stats?.missing || 0), 0) : 0;

  const L = [];
  L.push(`# Token Ledger ${label}（${from} ~ ${to}）`);
  L.push('');
  L.push(`> 生成时间：${new Date().toLocaleString('zh-CN', { hour12: false })} · 数据仅本机 · 汇率 ${fx}`);
  L.push('');
  L.push('## 总览');
  L.push('');
  L.push(`- 请求 ${fmtInt(totals.events)} 次 · 活跃 ${totals.active_days} 天 · 会话 ${fmtInt(totals.sessions)} 个`);
  L.push(`- 总 token **${fmtTok(totals.tokens)}**（新输入 ${fmtTok(totals.input_fresh)} / 缓存读 ${fmtTok(totals.cache_read)} / 缓存写 ${fmtTok(totals.cache_write)} / 输出 ${fmtTok(totals.output)}）`);
  L.push(`- 缓存命中率 ${(hit * 100).toFixed(1)}% · thinking 占输出 ${(thinkRatio * 100).toFixed(1)}%`);
  L.push('');
  L.push('## 费用三层');
  L.push('');
  L.push(`| 层 | 金额 | 说明 |`);
  L.push(`|---|---:|---|`);
  L.push(`| 精确 | ${fmtMoney(exact)} | 按量实付（协议价/官价未覆盖订阅部分） |`);
  L.push(`| 估算 | ${fmtMoney(estimated)} | 订阅内等价参考/占位价/工具自算 |`);
  L.push(`| 订阅固定 | ${fmtMoney(subsCny)}/月 | ${subs.map((s) => s.name).join('、') || '无'} |`);
  L.push(`| 待确认 | ${fmtInt(unpriced)} 条 | 未计价事件，费用未计入 |`);
  if (Number(totals.credit) > 0) L.push(`| credit 配额 | ${Number(totals.credit).toFixed(2)} | 订阅+赠送配额消耗，边际 0 |`);
  L.push('');
  L.push('## 分工具');
  L.push('');
  L.push('| 工具 | 请求 | token | 费用¥ | credit |');
  L.push('|---|---:|---:|---:|---:|');
  for (const p of providers) {
    L.push(`| ${p.provider} | ${fmtInt(p.events)} | ${fmtTok(p.tokens)} | ${(Number(p.cny) + Number(p.usd) * fx).toFixed(2)} | ${Number(p.credit).toFixed(1)} |`);
  }
  L.push('');
  L.push('## Top 模型');
  L.push('');
  L.push('| 模型 | 工具 | 请求 | token | 费用¥ |');
  L.push('|---|---|---:|---:|---:|');
  for (const m of models) {
    L.push(`| ${m.model} | ${m.provider} | ${fmtInt(m.events)} | ${fmtTok(m.tokens)} | ${(Number(m.cny) + Number(m.usd) * fx).toFixed(2)} |`);
  }
  L.push('');
  L.push('## 每日');
  L.push('');
  L.push('| 日期 | 请求 | token | 缓存命中率 |');
  L.push('|---|---:|---:|---:|');
  for (const d of days) {
    const p = Number(d.input_fresh) + Number(d.cache_read);
    L.push(`| ${d.day} | ${fmtInt(d.events)} | ${fmtTok(d.tokens)} | ${p > 0 ? ((Number(d.cache_read) / p) * 100).toFixed(1) + '%' : '–'} |`);
  }
  L.push('');
  L.push('## 异常与待办');
  L.push('');
  if (unpricedModels.length) {
    L.push(`未计价模型（${unpricedModels.length} 个）：` + unpricedModels.map((m) => `${m.model}(${fmtInt(m.events)}条)`).join('、'));
  } else {
    L.push('- 无未计价模型');
  }
  if (missing) L.push(`- ⚠ ${missing} 个日志归档被工具清理，存在漏采风险（建议提高同步频率）`);
  if (errs.length) L.push(`- ⚠ 上次同步解析失败：${errs.map((r) => r.name).join('、')}`);
  if (ls && Date.now() - Number(ls.ts) > 45 * 60e3) L.push('- ⚠ 同步报告过期，守护进程可能卡死');
  L.push('');
  return L.join('\n');
}