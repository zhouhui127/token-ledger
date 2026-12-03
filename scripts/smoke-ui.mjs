// UI 冒烟：真实 Chromium 渲染 + 价格编辑器全链路（补价→重算→删除→恢复）。
// 用法: node scripts/smoke-ui.mjs [--port 7789]
//
// Playwright 不是本项目的运行时依赖（主程序零第三方依赖），这里动态解析：
//   1) 环境变量 PLAYWRIGHT_MODULE 指定的模块
//   2) 本地 node_modules 里的 playwright（npm i -D playwright && npx playwright install chromium）
//   3) 兜底：作者机器上的固定路径
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

async function loadChromium() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    'playwright',
    'file:///D:/WorkSpace/code/campus-3d-lab/node_modules/playwright/index.mjs',
  ].filter(Boolean);
  const errs = [];
  for (const c of candidates) {
    try {
      const m = await import(c);
      if (m && m.chromium) return m.chromium;
    } catch (e) {
      errs.push(`${c}: ${e.code || e.message}`);
    }
  }
  console.error('[FATAL] 找不到 playwright。装法：npm i -D playwright && npx playwright install chromium');
  errs.forEach((e) => console.error('  - ' + e));
  process.exit(2);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.join(HERE, '..', 'docs');
fs.mkdirSync(SHOTS, { recursive: true });

const portIdx = process.argv.indexOf('--port');
const PORT = portIdx > 0 ? process.argv[portIdx + 1] : '7789';
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
}

const chromium = await loadChromium();
const browser = await chromium.launch({
  channel: process.env.PLAYWRIGHT_CHANNEL || 'chromium',
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push(String(e)));

try {
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);

  // 1. 总览渲染
  const kTokens = await page.textContent('#kTokens');
  check('总览 KPI token 渲染', kTokens && kTokens !== '–', kTokens);
  // 缓存（v1.14.0）：重复请求应命中缓存（明显快于冷算）
  const t0 = Date.now();
  await fetch(BASE + '/api/summary');
  const warmMs = Date.now() - t0;
  check('总览 summary 有缓存（重复请求 < 400ms）', warmMs < 400, `${warmMs} ms`);
  const kCost = await page.textContent('#kCost');
  check('费用 KPI 渲染', kCost && kCost.includes('¥'), kCost);
  // 环比行（v1.12.0）：token / 费用 / 命中率应显示 vs 上月（同期）对比
  const momTok = await page.textContent('#kTokensMom');
  const momCost = await page.textContent('#kCostMom');
  const momHit = await page.textContent('#kHitMom');
  check('环比行渲染', momTok.includes('vs') && momCost.includes('vs') && momHit.includes('vs'),
    `tok=${momTok} cost=${momCost} hit=${momHit}`);
  check('环比行含百分比', /↑|↓|→/.test(momTok) && /\d/.test(momCost), momCost);
  const bars = await page.locator('#trendWrap rect[data-hour]').count();
  check('24 小时图柱渲染', bars >= 24, `${bars} 个柱段`);
  const hourLabels = await page.locator('#trendWrap text.ax').allTextContents();
  check('24 小时图含 00 点刻度', hourLabels.includes('00') && hourLabels.includes('22'), hourLabels.filter((t) => /^\d\d$/.test(t)).join(','));
  const tools = await page.locator('#toolList .toolrow').count();
  check('分工具行渲染', tools >= 2, `${tools} 个工具`);
  const models = await page.locator('#modelRows tr').count();
  check('Top 模型表渲染', models >= 3, `${models} 行`);
  // 按项目聚合（v1.13.0）：项目排名 + 非项目来源分层，各档位之和 = 全量
  const projRows = await page.locator('#projRows tr').count();
  check('按项目聚合表渲染', projRows >= 1, `${projRows} 行`);
  const projApi = (await (await fetch(BASE + '/api/summary')).json()).projects || [];
  const projKinds = [...new Set(projApi.map((r) => r.kind))];
  check('项目分类含真实项目与非项目档位',
    projKinds.includes('project') && projKinds.some((k) => k === 'other' || k === 'nopath' || k === 'home'),
    projKinds.join(','));
  const projSum = projApi.reduce((a, r) => a + Number(r.tokens || 0), 0);
  const totTokens = Number((await (await fetch(BASE + '/api/summary')).json()).totals.tokens || 0);
  check('项目各档位 token 之和 = 全量', Math.abs(projSum - totTokens) < 1, `${projSum} vs ${totTokens}`);
  // 提示条是"状态驱动"的：未计价 / 守护未跑 / credit 未设系数 / 超预算 / 同步异常
  // v1.11 起范围内未计价已清零、credit 系数已设 → 条件可能全部不成立，此时应为空
  const alerts = await page.locator('#alerts .alert').count();
  const sumAlert = await (await fetch(BASE + '/api/summary')).json();
  const lsAlert = sumAlert.lastSync || {};
  const syncAgeMin = (Date.now() - Number(lsAlert.ts || 0)) / 60000;
  const syncErrs = (lsAlert.results || []).filter((r) => r.error).length;
  const missingArch = (lsAlert.results || []).reduce((a, r) => a + Number((r.stats && r.stats.missing) || 0), 0);
  const shouldAlert = (sumAlert.unpriced || []).length > 0
    || !(sumAlert.daemon && sumAlert.daemon.running)
    || (sumAlert.settings && sumAlert.settings.creditToCny == null && Number(sumAlert.cost && sumAlert.cost.credit) > 0)
    || syncErrs > 0
    || missingArch > 0
    || (sumAlert.daemon && sumAlert.daemon.running && syncAgeMin > 45);
  check('提示条按状态渲染', shouldAlert ? alerts >= 1 : alerts === 0,
    `${alerts} 条 / 应提示=${shouldAlert}`);
  const daemonTxt = await page.textContent('#daemonText');
  check('守护进程状态显示', daemonTxt.includes('运行中'), daemonTxt);

  // 1f. WB 订阅配额感知：含额内 credit 零边际 + 超额 reference 估算
  // WB 全周期订阅/免费档覆盖：credit 均为配额消耗，边际 0（含赠送积分叠加）
  // 先触发 reprice（daemon 刚入库的新事件 confidence 为 null，未重算 → 断言会竞态失败）
  await fetch(BASE + '/api/reprice', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  await new Promise((r) => setTimeout(r, 1500));
  const wbEarly = await (await fetch(BASE + '/api/events?provider=workbuddy&day=2026-11-02&limit=100')).json();
  const wbLate = await (await fetch(BASE + '/api/events?provider=workbuddy&limit=100')).json();
  const confEarly = new Set(wbEarly.rows.map((r) => r.price_confidence));
  const confLate = new Set(wbLate.rows.map((r) => r.price_confidence));
  // 至少有 reference（新同步的可能还是 null，不要求全部）
  check('WB 等价参考（月初/近日）', confEarly.has('reference') && confLate.has('reference'),
    `月初 ${[...confEarly].join(',')} / 近日 ${[...confLate].join(',')}`);
  const novSum = await (await fetch(BASE + '/api/summary')).json();
  check('WB 参考入估算层而非精确层', novSum.cost.byProvider.workbuddy.exactCny === 0 && novSum.cost.byProvider.workbuddy.estimatedCny > 0,
    `exact ${novSum.cost.byProvider.workbuddy.exactCny} / est ${novSum.cost.byProvider.workbuddy.estimatedCny.toFixed(2)}`);
  // CC 走百炼订阅：11 月 token 层为等价参考（估算层），精确层应为 0
  // 取整月 200 条（历史行稳定；避开守护进程刚入库、尚未重算的中间态）
  const ccNov = await (await fetch(BASE + '/api/events?provider=claude-code&day=2026-11&limit=200')).json();
  const ccRows = ccNov.rows;
  const OK_CONF = ['reference', 'official', 'covered', 'credit'];
  const badConf = ccRows.filter((r) => r.price_confidence && !OK_CONF.includes(r.price_confidence)).length;
  const coveredLike = ccRows.filter((r) => ['reference', 'covered'].includes(r.price_confidence)).length;
  check('CC 订阅内等价参考',
    badConf === 0 && coveredLike > 0 && novSum.cost.byProvider['claude-code'].estimatedCny > 0,
    `覆盖型 ${coveredLike}/${ccRows.length} 行 / 非法置信度 ${badConf} / exact ${novSum.cost.byProvider['claude-code'].exactCny} / est ${novSum.cost.byProvider['claude-code'].estimatedCny.toFixed(2)}`);

  // 1c. 工具状态卡：OpenClaw 有数据 + Trae/豆包/智谱 状态行
  const toolNames = await page.locator('#toolList .tname').allTextContents();
  check('OpenClaw 状态卡有数据', toolNames.some((t) => t.includes('OpenClaw')), toolNames.join(','));
  check('DeepSeek Harness 状态卡', toolNames.some((t) => t.includes('DeepSeek Harness')), toolNames.join(','));
  // 排除类工具（豆包/智谱）恒显示；Trae 走代理导入通道，仅在所选月有数据时才有数据行
  // → 按当月是否有 Trae 数据分别断言（Trae 数据在 2026-11，当前月可能没有）
  const traeEv = await (await fetch(BASE + '/api/events?provider=trae&limit=1')).json();
  const traeMonth = traeEv.rows && traeEv.rows[0] ? traeEv.rows[0].day.slice(0, 7) : null;
  const stateMonth = await page.evaluate(() => document.getElementById('monthSel')?.value || '');
  const expectTrae = !traeMonth || stateMonth === traeMonth;
  check('暂不做/排除工具显示状态',
    (expectTrae ? toolNames.some((t) => t.includes('Trae')) : true)
    && toolNames.some((t) => t.includes('豆包')) && toolNames.some((t) => t.includes('智谱清言')),
    `traeMonth=${traeMonth} cur=${stateMonth} names=${toolNames.join(',')}`);
  // OpenClaw 历史数据在归档月份：切到有数据的月份再断言 token 数
  const ocEv = await (await fetch(BASE + '/api/events?provider=openclaw&limit=1')).json();
  const ocMonth = ocEv.rows && ocEv.rows[0] ? ocEv.rows[0].day.slice(0, 7) : null;
  if (ocMonth) {
    await page.selectOption('#monthSel', ocMonth);
    // 条件等待：summary 含 7 适配器目录扫描，固定 sleep 在并发负载下会竞态
    await page.locator('#toolList .toolrow', { hasText: 'OpenClaw' })
      .filter({ hasText: '次请求' }).first().waitFor({ timeout: 8000 });
    const ocRow = await page.locator('#toolList .toolrow', { hasText: 'OpenClaw' }).first().textContent();
    check('OpenClaw 卡含 token 数（归档月份）', /亿|万/.test(ocRow), ocMonth + ' ' + ocRow.replace(/\s+/g, ' ').slice(0, 40));
    // 回到最新月份
    await page.selectOption('#monthSel', { index: 0 });
    await page.locator('#toolList .toolrow', { hasText: 'WorkBuddy' })
      .filter({ hasText: '次请求' }).first().waitFor({ timeout: 8000 });
  } else {
    check('OpenClaw 卡含 token 数（归档月份）', false, '无 openclaw 事件');
  }

  // 1d. 费用趋势切换
  await page.click('#trendMode .chip[data-m="cost"]');
  await page.waitForTimeout(300);
  const trendSub = await page.textContent('#trendSub');
  check('费用趋势模式', trendSub.includes('费用'), trendSub);
  const costBars = await page.locator('#trendWrap rect[data-hour]:not(.emptybar)').count();
  check('费用模式柱渲染', costBars >= 5, `${costBars} 个柱段`);
  await page.screenshot({ path: path.join(SHOTS, 'smoke-cost-trend.png'), fullPage: false });
  await page.click('#trendMode .chip[data-m="token"]');
  await page.waitForTimeout(300);

  // 1e. 会话抽屉
  await page.locator('#sessionRows tr.clickable').first().click();
  await page.locator('#drawerBody table tbody tr').first().waitFor({ timeout: 6000 });
  const drawerOpen = await page.isVisible('#drawer');
  const drawerHasTable = await page.locator('#drawerBody table tbody tr').count();
  check('会话抽屉打开且有明细', drawerOpen && drawerHasTable >= 1, `${drawerHasTable} 行`);
  await page.screenshot({ path: path.join(SHOTS, 'smoke-drawer.png'), fullPage: false });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  check('Esc 关闭抽屉', !(await page.isVisible('#drawer')));

  await page.screenshot({ path: path.join(SHOTS, 'smoke-overview.png'), fullPage: true });

  // 1g. 模型深度页：KPI / 命中率折线 / thinking 占比 / 会话排行
  await page.click('nav button[data-tab="models"]');
  await page.waitForSelector('#modelSel option', { state: 'attached', timeout: 6000 });
  await page.waitForSelector('#mHitWrap polyline', { timeout: 6000 });
  const mTok = await page.textContent('#mTokens');
  check('深度页 KPI 渲染', mTok !== '–', mTok);
  await page.selectOption('#modelSel', 'minimax-m3.1-flash');
  await page.waitForTimeout(800);
  const mThink = await page.textContent('#mThink');
  check('thinking 占比 > 0（回填后）', parseFloat(mThink) > 0, mThink);
  const mSess = await page.locator('#mSessionRows tr').count();
  check('深度页会话排行', mSess >= 1, `${mSess} 行`);
  await page.screenshot({ path: path.join(SHOTS, 'smoke-model.png'), fullPage: true });
  await page.click('nav button[data-tab="overview"]');
  await page.waitForTimeout(500);

  // 1h. 周报/备份/预算
  const md = await (await fetch(BASE + '/api/report.md?days=7')).text();
  check('周报 Markdown 生成', md.includes('# Token Ledger') && md.includes('## 费用三层') && md.includes('## 分工具'));
  const bk = await (await fetch(BASE + '/api/backup')).arrayBuffer();
  check('备份 zip 魔数', new Uint8Array(bk)[0] === 0x50 && new Uint8Array(bk)[1] === 0x4b, `${bk.byteLength} bytes`);
  await fetch(BASE + '/api/prices', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { budgetCny: 1 } }) });
  await page.click('nav button[data-tab="overview"]');
  await page.evaluate(() => loadSummary());
  await page.waitForTimeout(800);
  const alertsTxt = await page.textContent('#alerts');
  check('预算超支告警', alertsTxt.includes('超预算'), alertsTxt.slice(0, 40));
  await fetch(BASE + '/api/prices', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { budgetCny: null } }) });
  await page.evaluate(() => loadSummary());
  await page.waitForTimeout(500);

  // 1i. 模型对比视图
  await page.click('nav button[data-tab="compare"]');
  await page.waitForSelector('#cmpRows tr', { timeout: 8000 });
  const cmpRows = await page.locator('#cmpRows tr').count();
  check('对比表渲染', cmpRows >= 2, `${cmpRows} 行`);
  check('对比图渲染', (await page.locator('#cmpHit svg').count()) === 1 && (await page.locator('#cmpTrend polyline').count()) >= 2);
  await page.click('#tab-compare th[data-k="hit"]');
  await page.waitForTimeout(300);
  const hitCol = await page.locator('#cmpRows tr td:nth-child(4)').allTextContents();
  const hits = hitCol.map((t) => parseFloat(t));
  check('命中率排序生效', hits.every((v, i) => i === 0 || v <= hits[i - 1]), hits.join(','));
  const actBefore = await page.locator('#cmpChips .chip.active').count();
  await page.locator('#cmpChips .chip.active').first().click();
  await page.waitForTimeout(1500);
  const actAfter = await page.locator('#cmpChips .chip.active').count();
  check('多选联动', actAfter === actBefore - 1, `${actBefore} → ${actAfter}`);
  await page.screenshot({ path: path.join(SHOTS, 'smoke-compare.png'), fullPage: true });
  await page.click('nav button[data-tab="overview"]');
  await page.evaluate(() => loadSummary());
  await page.waitForTimeout(500);

  // 1j. 每日维度 + 悬浮小窗
  const today = new Date().toISOString().slice(0, 10);
  const day = await (await fetch(BASE + '/api/day?date=' + today)).json();
  check('日聚合接口', day.totals && Array.isArray(day.providers) && Array.isArray(day.hours) && Array.isArray(day.models));
  const from = new Date(Date.now() - 6 * 86400e3).toISOString().slice(0, 10);
  const rng = await (await fetch(BASE + '/api/range?from=' + from + '&to=' + today)).json();
  check('区间聚合接口', rng.days.length === 7 && rng.series.length > 0 && rng.providers.length > 0);
  const mini = await (await fetch(BASE + '/api/mini')).json();
  check('小窗接口', mini.totals && Array.isArray(mini.hours) && Array.isArray(mini.providers) && mini.updatedAt > 0);

  await page.click('#rangeBar .chip[data-r="7d"]');
  await page.waitForFunction(() => document.getElementById('rangeHint').textContent.includes('区间'), { timeout: 10000 });
  check('区间切换(近7日)', (await page.textContent('#rangeHint')).includes('区间'));
  await page.click('#rangeBar .chip[data-r="today"]');
  await page.waitForTimeout(800);
  check('区间切换(今日)', (await page.textContent('#rangeHint')).includes('区间'));
  await page.click('#rangeBar .chip[data-r="month"]');
  await page.waitForTimeout(1200);

  // 日钻取：趋势图已改为 24 小时粒度，改从月历热力图进当日详情
  await page.locator('#calGrid .calCell').first().click();
  await page.waitForSelector('#drawerBody table', { timeout: 10000 });
  check('日钻取抽屉', (await page.textContent('#drawerBody')).includes('当日详情'));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  const miniPage = await browser.newPage();
  await miniPage.goto(BASE + '/mini', { waitUntil: 'domcontentloaded' });
  await miniPage.waitForSelector('#spark svg', { timeout: 10000 });
  const miniBig = await miniPage.textContent('#big');
  check('小窗页面渲染', miniBig && miniBig !== '–', miniBig);
  await miniPage.close();

  // 1j2. 月历热力图
  const calCells = await page.locator('#calGrid .calCell').count();
  check('月历热力图渲染', calCells >= 28, `${calCells} 格`);
  if (calCells > 0) {
    await page.locator('#calGrid .calCell').nth(10).click();
    await page.waitForSelector('#drawerBody table', { timeout: 8000 });
    check('热力图钻取当日详情', (await page.textContent('#drawerBody')).includes('当日详情'));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
  }

  // 1k. 设置面板 + 挂件设置接口
  const w0 = await (await fetch(BASE + '/api/widget')).json();
  check('挂件设置接口', w0.widget && typeof w0.widget.enabled === 'boolean' && !!w0.widget.size, JSON.stringify(w0.widget));
  await page.click('#gearBtn');
  await page.waitForSelector('#settingsWrap:not(.hidden)', { timeout: 6000 });
  check('设置面板打开', await page.isVisible('#settingsCard'));
  const sizeChips = await page.locator('#setWidgetSize .chip').count();
  const onChips = await page.locator('#setWidgetOn .chip').count();
  const topChips = await page.locator('#setWidgetTop .chip').count();
  check('设置项齐全(开关/置顶/尺寸)', sizeChips === 3 && onChips === 2 && topChips === 2, `on=${onChips} top=${topChips} size=${sizeChips}`);
  await page.click('#settingsSave');
  await page.waitForTimeout(1200);
  const w1 = await (await fetch(BASE + '/api/widget')).json();
  check('设置保存生效', w1.widget && w1.widget.size === (w0.widget.size || 'small'), JSON.stringify(w1.widget));

  // 1k-2. 挂件位置：上报 → 落库 → 复位（posSeq +1 → 挂件回右上角）
  const posPost = await fetch(BASE + '/api/widget', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ posX: 321, posY: 234 }),
  }).then((r) => r.json());
  check('挂件位置上报落库', posPost.widget && posPost.widget.posX === 321 && posPost.widget.posY === 234, JSON.stringify(posPost.widget));
  const miniTxt = await fetch(BASE + '/api/mini.txt').then((r) => r.text());
  check('mini.txt 下发位置', /posx=321/.test(miniTxt) && /posy=234/.test(miniTxt), miniTxt.split('\n').filter((l) => l.startsWith('pos')).join('|'));
  const seqBefore = posPost.widget.posSeq;
  const posReset = await fetch(BASE + '/api/widget', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ posX: null, posY: null }),
  }).then((r) => r.json());
  check('挂件位置可复位', posReset.widget && posReset.widget.posX === null && posReset.widget.posY === null
    && Number(posReset.widget.posSeq) === Number(seqBefore) + 1, JSON.stringify(posReset.widget));

  // 1k-3. 价格覆盖：deepseek-flash / deepseek-v4-flash 已按 v4.1 同价补录，且未计价清单排除范围外工具
  const priceApi = await (await fetch(BASE + '/api/prices')).json();
  const deepseekEntries = (priceApi.effective || []).filter((e) => /deepseek-flash|deepseek-v4-flash/.test(e.id));
  check('deepseek 旧模型名已补价', deepseekEntries.length >= 2
    && deepseekEntries.every((e) => Number(e.input) === 1 && Number(e.output) === 4 && Number(e.cacheRead) === 0.02),
    JSON.stringify(deepseekEntries.map((e) => ({ id: e.id, in: e.input, out: e.output, cr: e.cacheRead }))));
  const scopeUnpriced = (priceApi.modelsUnpricedScope || []).filter((m) => Number(m.unpriced) > 0);
  check('未计价清单排除范围外 provider',
    scopeUnpriced.every((m) => m.provider !== 'codex-cli' && m.provider !== 'kimi-code'),
    scopeUnpriced.map((m) => `${m.provider}/${m.model}`).join(','));
  // 范围内不应再有未计价模型（ZCode 已按"免费额度不计费"登记订阅 → covered）
  check('范围内无未计价模型', scopeUnpriced.length === 0,
    scopeUnpriced.map((m) => `${m.provider}/${m.model}=${m.unpriced}`).join(','));
  const zcodeSub = (priceApi.settings.subscriptions || []).find((s) => (s.covers || []).includes('zcode'));
  check('ZCode 免费额度订阅已登记', !!zcodeSub && Number(zcodeSub.monthlyCny) === 0,
    JSON.stringify(zcodeSub || null));

  // 1b. 暗黑模式：切换 → 样式生效 → 图表跟随 → 刷新持久化 → 切回
  await page.click('#themeBtn');
  await page.waitForTimeout(400);
  const theme1 = await page.evaluate(() => document.documentElement.dataset.theme);
  check('切换暗黑模式', theme1 === 'dark', theme1);
  const bodyBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check('暗黑背景生效', bodyBg === 'rgb(20, 23, 20)', bodyBg);
  const gridStroke = await page.evaluate(() => getComputedStyle(document.querySelector('#trendWrap line.gl')).stroke);
  check('图表网格跟随主题', gridStroke === 'rgb(38, 43, 36)', gridStroke);
  const barFill = await page.evaluate(() => document.querySelector('#trendWrap rect[data-hour]:not(.emptybar)').getAttribute('fill'));
  check('图表柱色板更新', ['#7FA8CC', '#5E8F7C', '#E0B45C', '#7CC4A4'].includes(barFill), barFill);
  await page.screenshot({ path: path.join(SHOTS, 'smoke-overview-dark.png'), fullPage: true });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  const theme2 = await page.evaluate(() => document.documentElement.dataset.theme);
  check('刷新后主题持久化', theme2 === 'dark', theme2);
  await page.click('#themeBtn');
  await page.waitForTimeout(300);
  const theme3 = await page.evaluate(() => document.documentElement.dataset.theme);
  check('切回浅色模式', theme3 === 'light', theme3);

  // 2. 明细视图
  await page.click('nav button[data-tab="events"]');
  await page.waitForTimeout(800);
  const evRows = await page.locator('#evRows tr').count();
  check('明细表渲染', evRows >= 10, `${evRows} 行`);
  const evCount = await page.textContent('#evCount');
  check('明细总数显示', /共 [\d,]+ 条/.test(evCount), evCount);
  // 筛选 Claude Code
  await page.selectOption('#fProvider', 'claude-code');
  await page.click('#fApply');
  await page.waitForTimeout(600);
  const firstProvider = await page.textContent('#evRows tr:first-child td:nth-child(2)');
  check('明细筛选生效', firstProvider === 'Claude Code', firstProvider);
  await page.screenshot({ path: path.join(SHOTS, 'smoke-events.png'), fullPage: false });

  // 3. 价格表视图
  await page.click('nav button[data-tab="prices"]');
  await page.waitForTimeout(800);
  const priceRows = await page.locator('#priceRows tr').count();
  check('价格表渲染', priceRows >= 5, `${priceRows} 条`);
  const fxVal = await page.inputValue('#setFx');
  check('汇率设置回显', Number(fxVal) === 7.1, fxVal);
  const labelH = await page.evaluate(() =>
    document.querySelector('#setCredit').closest('.field').querySelector('label').getBoundingClientRect().height);
  check('credit 系数标签单行', labelH < 22, labelH.toFixed(1) + 'px');
  await page.hover('label.oneline .info');
  await page.waitForTimeout(250);
  const tipContent = await page.evaluate(() =>
    getComputedStyle(document.querySelector('label.oneline .info'), '::after').content);
  check('感叹号悬浮显示说明', tipContent && tipContent !== 'none' && tipContent.includes('credit'), tipContent.slice(0, 24));
  await page.mouse.move(10, 10);
  await page.waitForTimeout(150);
  const unpricedRows = await page.locator('#unpricedPrices tr').count();
  // 范围内已无未计价模型 → 页面显示"✓ 所有已采集模型均有价格"（0 行表格）
  const unpricedEmpty = await page.locator('#unpricedPrices .empty').count();
  check('未计价模型列表（范围内已清空则显示空态）', unpricedRows >= 1 || unpricedEmpty === 1,
    `${unpricedRows} 行 / 空态 ${unpricedEmpty}`);
  // 范围外工具（Codex CLI / Kimi Code）缺价属预期，不该出现在"欠价"清单里
  const unpricedProviders = await page.evaluate(() =>
    [...document.querySelectorAll('#unpricedPrices tbody tr')].map((tr) => tr.children[1]?.textContent.trim()));
  check('未计价清单排除范围外工具',
    !unpricedProviders.includes('Codex CLI') && !unpricedProviders.includes('Kimi Code'),
    unpricedProviders.join('/'));
  // deepseek-flash / deepseek-v4-flash 已补价（用户确认与 v4.1 同价），不该再列为未计价
  const priceModels = await page.evaluate(() =>
    [...document.querySelectorAll('#unpricedPrices tbody tr')].map((tr) => tr.children[0]?.textContent.trim()));
  check('已补价模型不再列为未计价',
    !priceModels.includes('deepseek-flash') && !priceModels.includes('deepseek-v4-flash'),
    priceModels.join('/'));

  // 3b. 订阅固定成本全链路：添加 → 总览列示 → 删除
  const basePrices = await (await fetch(BASE + '/api/prices')).json();
  const curMonth = (await (await fetch(BASE + '/api/summary')).json()).month;
  const baseMonthly = (basePrices.settings.subscriptions || [])
    .filter((x) => x.from <= curMonth && (!x.to || x.to >= curMonth))
    .reduce((a, x) => a + Number(x.monthlyCny), 0);
  const expectSub = (baseMonthly + 39).toFixed(2);

  await page.click('#addSubBtn');
  await page.fill('#sName', '冒烟订阅');
  await page.fill('#sMonthly', '39');
  await page.fill('#sFrom', '2026-11');
  await page.click('#sSave');
  await page.locator('#subRows tr', { hasText: '冒烟订阅' }).waitFor({ timeout: 20000 });
  const subRow = await page.locator('#subRows tr', { hasText: '冒烟订阅' }).count();
  check('订阅条目保存', subRow === 1, `${subRow} 行`);
  await page.click('nav button[data-tab="overview"]');
  await page.waitForFunction((exp) => document.getElementById('kSubs').textContent.includes(exp), expectSub, { timeout: 15000 });
  const kSubs = await page.textContent('#kSubs');
  const kSubsTip = await page.getAttribute('#kSubs .info', 'data-tip');
  check('总览列示订阅月费（紧凑行）', kSubs.includes(expectSub) && !kSubs.includes('冒烟订阅'), kSubs.slice(0, 40) + ' expect ' + expectSub);
  await page.hover('#kSubs .info');
  await page.waitForFunction(() => {
    const el = document.querySelector('#kSubs .info');
    if (!el) return false;
    return getComputedStyle(el, '::after').content.includes('冒烟订阅');
  }, { timeout: 10000 });
  const kSubsTipShown = await page.evaluate(() =>
    getComputedStyle(document.querySelector('#kSubs .info'), '::after').content);
  check('订阅感叹号悬浮显示明细', kSubsTipShown.includes('冒烟订阅'), kSubsTipShown.slice(0, 30));
  await page.mouse.move(10, 10);
  await page.click('nav button[data-tab="prices"]');
  await page.waitForTimeout(800);
  // 按行定位删除按钮：基线订阅存在时 first() 会误删第一行
  await page.locator('#subRows tr', { hasText: '冒烟订阅' }).locator('[data-delsub]').click();
  await page.locator('#subRows tr', { hasText: '冒烟订阅' }).waitFor({ state: 'detached', timeout: 20000 });
  const subGone = await page.locator('#subRows tr', { hasText: '冒烟订阅' }).count();
  check('订阅删除恢复', subGone === 0);
  const subBaseline = await page.locator('#subRows tr', { hasText: 'Coding Plan Pro' }).count();
  check('基线订阅未被误删', subBaseline === 1);
  await page.screenshot({ path: path.join(SHOTS, 'smoke-prices.png'), fullPage: true });

  // 4. 价格编辑器全链路：ark 历史已标「订阅已覆盖」，补占位价 → 转等价参考 → 删除恢复 covered
  // 断言用置信度迁移（确定性），不用全局计数（活数据漂移）。生效日设为过去覆盖历史事件。
  const arkConfs = async () => {
    const d = await (await fetch(BASE + '/api/events?model=ark-code-latest&limit=5')).json();
    return new Set(d.rows.map((r) => r.price_confidence));
  };
  const confBefore = await arkConfs();
  check('ark 历史订阅已覆盖徽章', confBefore.has('covered'), [...confBefore].join(','));
  const before = await (await fetch(BASE + '/api/summary?month=2026-06')).json();

  await page.click('#addPriceBtn');
  await page.waitForTimeout(300);
  const formVisible = await page.isVisible('#priceFormCard');
  check('补价格表单打开', formVisible);
  await page.fill('#pId', 'smoke-test-ark');
  await page.fill('#pMatch', '^ark-code-latest');
  await page.fill('#pInput', '1');
  await page.fill('#pOutput', '1');
  await page.fill('#pFrom', '2026-01-01');
  await page.selectOption('#pConf', 'placeholder');
  await page.fill('#pSource', 'UI 冒烟测试占位价（脚本自动删除）');
  await page.click('#pSave');
  await page.waitForTimeout(2500);

  const confAfter = await arkConfs();
  check('补价后转等价参考', confAfter.has('reference') && !confAfter.has('covered'), [...confAfter].join(','));
  const after = await (await fetch(BASE + '/api/summary?month=2026-06')).json();
  check('补价后估算费用增加', after.cost.estimatedCny > before.cost.estimatedCny, `¥${after.cost.estimatedCny.toFixed(2)}`);
  const userBadge = await page.locator('#priceRows .badge.b-builtin', { hasText: '自定义' }).count();
  check('自定义条目标记', userBadge >= 1, `${userBadge} 条`);

  // 删除恢复
  await page.locator('#priceRows [data-del="smoke-test-ark"]').click();
  await page.waitForTimeout(2500);
  const confRestored = await arkConfs();
  check('删除后恢复订阅已覆盖', confRestored.has('covered'), [...confRestored].join(','));
  const leftover = await page.locator('#priceRows [data-del="smoke-test-ark"]').count();
  check('测试条目已清除', leftover === 0);

  // 5. 控制台无错误
  check('控制台无 JS 错误', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
} catch (err) {
  check('执行异常', false, String(err));
  await page.screenshot({ path: path.join(SHOTS, 'smoke-error.png'), fullPage: true }).catch(() => {});
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n合计 ${results.length} 项：PASS ${results.length - failed.length}，FAIL ${failed.length}`);
process.exit(failed.length ? 1 : 0);