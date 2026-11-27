#!/usr/bin/env node
// 各适配器的验收用例：基于本机真实数据跑一遍，不写入主库。
import * as workbuddy from '../src/adapters/workbuddy.mjs';
import * as kimiCode from '../src/adapters/kimi-code.mjs';
import * as zcode from '../src/adapters/zcode.mjs';
import * as minimaxCode from '../src/adapters/minimax-code.mjs';
import * as claudeCode from '../src/adapters/claude-code.mjs';
import * as codexCli from '../src/adapters/codex-cli.mjs';
import * as openclaw from '../src/adapters/openclaw.mjs';
import * as deepseekHarness from '../src/adapters/deepseek-harness.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/core/db.mjs';
import { openReadonlyCopy } from '../src/core/sqlite-copy.mjs';
import { estimateCost, matchPrice, loadPricing } from '../src/core/pricing.mjs';
import { zipStore, zipRead } from '../src/core/zip.mjs';
import { buildReportMd } from '../src/core/report-md.mjs';

const results = [];
function record(tool, status, message) {
  results.push({ tool, status, message });
  console.log(`[${status}] ${tool} — ${message}`);
}
const fmt = (n) => Number(n || 0).toLocaleString('en-US');

function freshCursor() {
  return { files: {}, sqlite: {} };
}

function checkWorkBuddy() {
  const det = workbuddy.detect();
  if (!det.found) return record('WorkBuddy', 'SKIP', '本机无 ~/.workbuddy/projects');

  const cursor = freshCursor();
  const { events } = workbuddy.sync({ cursor });

  const negative = events.filter((e) => e.inputFresh < 0).length;
  const creditSum = events.reduce((acc, e) => acc + Number(e.credit || 0), 0);

  const again = workbuddy.sync({ cursor }).events.length;

  const lines = [
    `事件数 ${fmt(events.length)}`,
    `inputFresh<0 的条数 ${negative}`,
    `credit 合计 ${creditSum.toFixed(2)}`,
    `重复同步新增 ${again}`,
  ];

  // credit_json 是 turn 级计费，JSONL 的 credit 是 request 级，且 session_usage 并不覆盖全部会话，
  // 因此这里只做量级校验（防重复计数这类翻倍错误），不做 1% 精确对账。
  const rec = workbuddy.reconcile();
  let creditOk = true;
  if (rec) {
    const diff = Math.abs(creditSum - rec.creditTotal) / Math.max(rec.creditTotal, 1);
    creditOk = diff < 0.05;
    const sessions = new Set(events.map((e) => e.sessionId).filter(Boolean)).size;
    lines.push(
      `credit_json 对账 ${rec.creditTotal.toFixed(2)}（偏差 ${(diff * 100).toFixed(2)}%，覆盖 ${rec.sessions}/${sessions} 个会话）`,
    );
  } else {
    lines.push('无 workbuddy.db，跳过 credit 对账');
  }

  const pass = events.length > 0 && negative === 0 && again === 0 && creditOk;
  record('WorkBuddy', pass ? 'PASS' : 'FAIL', lines.join('；'));
}

function checkKimi() {
  const det = kimiCode.detect();
  if (!det.found) return record('Kimi Code', 'SKIP', '本机无 ~/.kimi-code/sessions');

  const cursor = freshCursor();
  const { events, stats } = kimiCode.sync({ cursor });

  const byFile = new Map();
  for (const e of events) {
    const list = byFile.get(e.source) || [];
    list.push(e.ts);
    byFile.set(e.source, list);
  }
  let monotonic = true;
  for (const list of byFile.values()) {
    for (let i = 1; i < list.length; i++) {
      if (list[i] < list[i - 1]) {
        monotonic = false;
        break;
      }
    }
    if (!monotonic) break;
  }

  const again = kimiCode.sync({ cursor }).events.length;
  const pass = events.length > 0 && monotonic && again === 0;
  record(
    'Kimi Code',
    pass ? 'PASS' : 'FAIL',
    `事件数 ${fmt(events.length)}（turn ${stats.scope.turn} / session ${stats.scope.session}）；时间单调 ${monotonic}；重复同步新增 ${again}`,
  );
}

function checkZCode() {
  const det = zcode.detect();
  if (!det.found) return record('ZCode', 'SKIP', '本机未安装 ZCode（无 ~/.zcode/cli/db/db.sqlite）');

  const { db, close } = openReadonlyCopy(det.dbPath);
  let rowCount = 0;
  try {
    rowCount = Number(db.prepare('SELECT COUNT(*) AS n FROM model_usage').get().n);
  } finally {
    close();
  }

  const cursor = freshCursor();
  const { events } = zcode.sync({ cursor });
  const unique = new Set(events.map((e) => e.dedupeKey)).size;
  const negative = events.filter((e) => e.inputFresh < 0).length;
  const pass = events.length === rowCount && unique === events.length && negative === 0;
  record(
    'ZCode',
    pass ? 'PASS' : 'FAIL',
    `表行数 ${fmt(rowCount)}；事件数 ${fmt(events.length)}；去重键唯一 ${unique === events.length}；inputFresh<0 ${negative}`,
  );
}

function checkMiniMax() {
  const det = minimaxCode.detect();
  if (!det.found) {
    return record('MiniMax Code', 'SKIP', '已安装但无会话数据，探针待首次真实会话复测');
  }
  const db = openDb();
  const { events, stats } = minimaxCode.sync({ cursor: freshCursor(), db });
  const pass = Boolean(stats.schema) && events.length > 0;
  if (!events.length) return record('MiniMax Code', 'SKIP', '检测到会话文件但尚无可解析 usage 事件，待首次真实会话复测');
  record(
    'MiniMax Code',
    pass ? 'PASS' : 'FAIL',
    `锁定 schema ${JSON.stringify(stats.schema)}；事件数 ${fmt(events.length)}`,
  );
}

function checkJsonlCli(mod, label, hint) {
  const det = mod.detect();
  if (!det.found) return record(label, 'SKIP', hint);

  const cursor = freshCursor();
  const { events, stats } = mod.sync({ cursor });
  const unique = new Set(events.map((e) => e.dedupeKey)).size;
  const negative = events.filter((e) => e.inputFresh < 0).length;
  const again = mod.sync({ cursor }).events.length;
  const pass = events.length > 0 && unique === events.length && negative === 0 && again === 0;
  record(
    label,
    pass ? 'PASS' : 'FAIL',
    `事件数 ${fmt(events.length)}；去重键唯一 ${unique === events.length}；inputFresh<0 ${negative}；重复同步新增 ${again}` +
      (stats.duplicated ? `；过滤流式重复行 ${fmt(stats.duplicated)}` : ''),
  );
}

function checkPricing() {
  const lines = [];
  let pass = true;

  // 1) 协议价算例：MiniMax-M3.1-Flash ¥1/¥4，1M 新输入 + 1M 输出 = ¥5
  const est = estimateCost('minimax-m3.1-flash', { inputFresh: 1e6, output: 1e6, cacheRead: 0, cacheWrite: 0 }, '2026-11-01');
  const ok1 = est.priced && est.cny != null && Math.abs(est.cny - 5) < 1e-9 && est.confidence === 'official' && est.estimated === 0;
  lines.push(`协议价算例 ¥5 ${ok1 ? '✓' : '✗ 实际 ' + JSON.stringify(est)}`);
  pass = pass && ok1;

  // 2) 缓存读折扣：1M cache_read × ¥0.1 = ¥0.1
  const est2 = estimateCost('minimax-m3.1-flash', { inputFresh: 0, output: 0, cacheRead: 1e6, cacheWrite: 0 }, '2026-11-01');
  const ok2 = est2.priced && Math.abs(est2.cny - 0.1) < 1e-9;
  lines.push(`缓存读算例 ¥0.1 ${ok2 ? '✓' : '✗'}`);
  pass = pass && ok2;

  // 3) 日期版本化：生效日之前的查询不应命中该价格
  const entry = matchPrice('minimax-m3.1-flash', '2026-11-01');
  const before = matchPrice('minimax-m3.1-flash', '2020-01-01');
  const ok3 = entry && (!before || before.id !== entry.id || String(before.effectiveFrom) <= '2020-01-01');
  lines.push(`日期版本化 ${ok3 ? '✓' : '✗'}`);
  pass = pass && ok3;

  // 3b) 峰谷价逐请求区分：DeepSeek 高峰(10点)输入2+输出8=¥10/M；空闲(20点)1+4=¥5/M
  const peakTs = new Date(2026, 10, 2, 10, 0, 0).getTime();
  const offTs = new Date(2026, 10, 2, 20, 0, 0).getTime();
  const u1 = { inputFresh: 1e6, output: 1e6, cacheRead: 0, cacheWrite: 0 };
  const ep = estimateCost('deepseek-v4.1-flash', u1, '2026-11-02', peakTs);
  const eo = estimateCost('deepseek-v4.1-flash', u1, '2026-11-02', offTs);
  const okPeak = ep.priced && Math.abs(ep.cny - 10) < 1e-9 && eo.priced && Math.abs(eo.cny - 5) < 1e-9;
  lines.push(`峰谷逐请求 ¥10/¥5 ${okPeak ? '✓' : '✗ ' + JSON.stringify([ep.cny, eo.cny])}`);
  pass = pass && okPeak;

  // 4) 未知模型 → 未计价（不编造价格）
  const est4 = estimateCost('totally-unknown-model-xyz', { inputFresh: 100, output: 100, cacheRead: 0, cacheWrite: 0 }, '2026-11-01');
  const ok4 = !est4.priced;
  lines.push(`未知模型不估价 ${ok4 ? '✓' : '✗'}`);
  pass = pass && ok4;

  // 5) 库内一致性：已计价事件 cost_usd / cost_cny 恰好一列有值；token 非负
  const db = openDb();
  const bad = db.prepare(`
    SELECT COUNT(*) AS n FROM usage_event
    WHERE (cost_usd IS NOT NULL AND cost_cny IS NOT NULL)
       OR input_fresh < 0 OR output < 0 OR cache_read < 0 OR cache_write < 0
  `).get().n;
  const ok5 = Number(bad) === 0;
  lines.push(`库内费用/非负一致性 ${ok5 ? '✓' : '✗ 异常 ' + bad + ' 条'}`);
  pass = pass && ok5;

  // 6) credit 事件不应被价格表覆盖（WorkBuddy 实计优先）
  const creditPriced = db.prepare(`
    SELECT COUNT(*) AS n FROM usage_event WHERE credit IS NOT NULL AND price_confidence NOT IN ('credit','reference')
  `).get().n;
  const ok6 = Number(creditPriced) === 0;
  lines.push(`credit 实计优先 ${ok6 ? '✓' : '✗ 被覆盖 ' + creditPriced + ' 条'}`);
  pass = pass && ok6;

  record('价格体系', pass ? 'PASS' : 'FAIL', lines.join('；'));
}

function checkOpenClaw() {
  const det = openclaw.detect();
  if (!det.found) return record('OpenClaw', 'SKIP', '本机无 ~/.openclaw/agents/*/sessions');
  const cursor = freshCursor();
  const { events, stats } = openclaw.sync({ cursor });
  const unique = new Set(events.map((e) => e.dedupeKey)).size;
  const negative = events.filter((e) => e.inputFresh < 0).length;
  const again = openclaw.sync({ cursor }).events.length;
  const pass = events.length > 0 && unique === events.length && negative === 0 && again === 0;
  record(
    'OpenClaw',
    pass ? 'PASS' : 'FAIL',
    `事件数 ${fmt(events.length)}；去重键唯一 ${unique === events.length}；inputFresh<0 ${negative}；重复同步新增 ${again}；zst 归档 ${stats.zst}；已被清理 ${stats.missing}`,
  );
}

function checkLauncher() {
  const launch = fileURLToPath(new URL('./launch.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [launch, '--check'], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  const ok = r.status === 0 && /"web":\s*true/.test(r.stdout || '');
  record('桌面启动器', ok ? 'PASS' : 'FAIL', `--check exit ${r.status}：${(r.stdout || r.stderr || '').trim().slice(0, 80)}`);
}

function checkHarness() {
  const det = deepseekHarness.detect();
  if (!det.found) return record('DeepSeek Harness', 'SKIP', '本机无 ~/.dsh/sessions');
  const cursor = freshCursor();
  const { events, stats } = deepseekHarness.sync({ cursor });
  const unique = new Set(events.map((e) => e.dedupeKey)).size;
  const negative = events.filter((e) => e.inputFresh < 0).length;
  const again = deepseekHarness.sync({ cursor }).events.length;
  const pass = events.length > 0 && unique === events.length && negative === 0 && again === 0;
  record(
    'DeepSeek Harness',
    pass ? 'PASS' : 'FAIL',
    `事件数 ${fmt(events.length)}；帧 ${stats.frames}；去重唯一 ${unique === events.length}；inputFresh<0 ${negative}；重复同步新增 ${again}`,
  );
}

function checkReportZip() {
  const entries = [
    { name: 'a.txt', buf: Buffer.from('hello 备份') },
    { name: 'b.bin', buf: Buffer.from([0, 1, 2, 255]) },
  ];
  const back = zipRead(zipStore(entries));
  const okZip = back.length === 2 && back[0].buf.equals(entries[0].buf) && back[1].buf.equals(entries[1].buf);
  const md = buildReportMd(openDb(), { from: '2026-11-01', to: '2026-11-30', label: '月报 2026-11' });
  const okMd = md.includes('# Token Ledger') && md.includes('## 费用三层') && md.includes('## 分工具');
  record('周报/备份zip', okZip && okMd ? 'PASS' : 'FAIL', `zip roundtrip ${okZip}；md 章节 ${okMd}`);
}

console.log('token-dashboard 适配器验收\n');
checkReportZip();
checkLauncher();
checkHarness();
checkOpenClaw();
checkWorkBuddy();
checkKimi();
checkZCode();
checkMiniMax();
checkJsonlCli(claudeCode, 'Claude Code', '本机无 ~/.claude/projects');
checkJsonlCli(codexCli, 'Codex CLI', '本机无 ~/.codex/sessions');
checkPricing();

const failed = results.filter((r) => r.status === 'FAIL');
console.log(`\n合计 ${results.length} 项：PASS ${results.filter((r) => r.status === 'PASS').length}，SKIP ${results.filter((r) => r.status === 'SKIP').length}，FAIL ${failed.length}`);
if (failed.length) process.exitCode = 1;
