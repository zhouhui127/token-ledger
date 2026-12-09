#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ADAPTERS, pickAdapters } from './adapters/index.mjs';
import { loadCursor, saveCursor } from './core/cursor.mjs';
import {
  createImportBatch,
  dayTotals,
  finishImportBatch,
  getMeta,
  insertEvents,
  listImportBatches,
  modelTotals,
  openDb,
  providerDayTotals,
  providerTotals,
  setMeta,
  undoImportBatch,
} from './core/db.mjs';
import { DATA_DIR, DB_PATH, HOME } from './core/paths.mjs';
import { runSync } from './core/sync.mjs';
import { csvTemplate, parseImport } from './core/importer.mjs';
import { repriceAll } from './core/reprice.mjs';
import { backfillMissingTs, backfillThinking } from './core/backfill.mjs';
import { loadPricing, saveSettings, toCny } from './core/pricing.mjs';
import { startServer } from './server.mjs';

const ENTRY = fileURLToPath(import.meta.url);
const DAEMON_LOG = path.join(DATA_DIR, 'daemon.log');
const DAEMON_PID = path.join(DATA_DIR, 'daemon.pid');
const DAEMON_VBS = path.join(DATA_DIR, 'daemon.vbs');
const STARTUP_NAME = 'TokenDashboardDaemon.vbs';
const MAC_LABEL = 'com.tokenledger.daemon';

const HELP = `token-dashboard — 本地优先的 AI Agent token 用量统计

用法:
  token-dashboard web     [--port 7788] [--no-open] [--no-sync]
                                                启动本地仪表盘
  token-dashboard daemon  [--interval 15]       常驻后台，定时增量同步
  token-dashboard autostart [on|off]            注册/取消 Windows 开机自启
  token-dashboard status  [--json]              查看各工具检测状态与已入库统计
  token-dashboard sync    [--only a,b] [--json] 增量同步各工具用量
  token-dashboard import  <file.csv|json> [--provider trae] [--dry-run]
                                                手动导入用量（Trae/豆包/Cursor 等）
  token-dashboard import  --list               查看导入批次
  token-dashboard import  --undo <batchId>     撤销整批导入
  token-dashboard import  --template           输出导入模板 CSV
  token-dashboard report  [--month YYYY-MM] [--json]
                                                查看月度报表（默认当月）
  token-dashboard config  [--usd-cny 7.2]       查看/设置成本折算汇率
  token-dashboard reprice [--json]              按当前价格表全量重算历史费用
  token-dashboard backfill [--json]             回填历史 thinking token（CC 日志）
  token-dashboard help

支持的工具: ${ADAPTERS.map((a) => a.id).join(', ')}
数据库: ${DB_PATH}
守护日志: ${DAEMON_LOG}
`;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--only') args.only = argv[++i];
    else if (a === '--month') args.month = argv[++i];
    else if (a === '--port') args.port = Number(argv[++i]);
    else if (a === '--interval') args.interval = Number(argv[++i]);
    else if (a === '--provider') args.provider = argv[++i];
    else if (a === '--dry-run') args.dry = true;
    else if (a === '--template') args.template = true;
    else if (a === '--list') args.list = true;
    else if (a === '--undo') args.undo = argv[++i];
    else if (a === '--usd-cny') args['usd-cny'] = argv[++i];
    else if (a === '--no-open') args.open = false;
    else if (a === '--no-sync') args.sync = false;
    else if (a === '-h' || a === '--help') args.help = true;
    else args._.push(a);
  }
  return args;
}

const fmt = (n) => Number(n || 0).toLocaleString('en-US');
const pad = (s, n) => String(s).padEnd(n, ' ');
const padStart = (s, n) => String(s).padStart(n, ' ');

function monthPrefix(month) {
  if (!month) {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }
  if (!/^\d{4}-\d{2}$/.test(month)) {
    throw new Error(`--month 需要 YYYY-MM 格式，收到: ${month}`);
  }
  return month;
}

function cmdStatus(args) {
  const db = openDb();
  const totals = new Map(providerTotals(db).map((r) => [r.provider, r]));
  const rows = ADAPTERS.map((a) => {
    const det = a.detect();
    const t = totals.get(a.id);
    return {
      id: a.id,
      name: a.name,
      found: det.found,
      detail: det.detail,
      events: t?.events ?? 0,
      tokens: t?.tokens ?? 0,
    };
  });

  if (args.json) {
    console.log(JSON.stringify({ db: DB_PATH, adapters: rows }, null, 2));
    return;
  }

  console.log(`数据库: ${DB_PATH}\n`);
  console.log(`${pad('工具', 16)}${pad('检测', 8)}${padStart('事件数', 10)}${padStart('总 token', 14)}  说明`);
  console.log('-'.repeat(84));
  for (const r of rows) {
    console.log(
      `${pad(r.name, 16)}${pad(r.found ? '已发现' : '未发现', 8)}${padStart(fmt(r.events), 10)}${padStart(fmt(r.tokens), 14)}  ${r.detail}`,
    );
  }
}

function cmdSync(args) {
  const db = openDb();
  const cursor = loadCursor();
  const { insertedTotal, results } = runSync(db, pickAdapters(args.only), cursor);
  saveCursor(cursor);

  if (args.json) {
    console.log(JSON.stringify({ insertedTotal, results }, null, 2));
    return;
  }

  for (const r of results) {
    if (r.skipped) {
      console.log(`- ${r.name}: 跳过（${r.detail}）`);
    } else if (r.error) {
      console.log(`! ${r.name}: 失败 ${r.error}`);
    } else {
      console.log(
        `+ ${r.name}: 扫描 ${fmt(r.scanned)} 行，解析 ${fmt(r.events)} 条，新入库 ${fmt(r.inserted)} 条（${r.ms}ms）`,
      );
    }
  }
  console.log(`\n本次共新增 ${fmt(insertedTotal)} 条记录。`);
}

function cmdImport(args) {
  if (args.template) {
    console.log(csvTemplate());
    return;
  }

  if (args.list) {
    const batches = listImportBatches(openDb(), 20);
    if (!batches.length) {
      console.log('还没有导入批次');
      return;
    }
    for (const b of batches) {
      const when = new Date(b.created_at).toLocaleString('zh-CN', { hour12: false });
      console.log(
        `#${b.id}  ${when}  ${b.file_name || '-'}  新增 ${fmt(b.rows_inserted)} / 解析 ${fmt(b.rows_parsed)}`,
      );
    }
    return;
  }

  if (args.undo) {
    const id = Number(args.undo);
    if (!Number.isInteger(id) || id <= 0) {
      console.log('用法: token-dashboard import --undo <batchId>');
      process.exitCode = 1;
      return;
    }
    const result = undoImportBatch(openDb(), id);
    console.log(
      result ? `已撤销批次 #${id}，删除 ${fmt(result.deleted)} 条` : `批次 #${id} 不存在`,
    );
    return;
  }

  const file = args._[1];
  if (!file) {
    console.log('用法: token-dashboard import <file.csv|file.json> [--provider trae] [--dry-run]');
    console.log('批次: token-dashboard import --list | --undo <batchId>');
    console.log('模板: token-dashboard import --template');
    process.exitCode = 1;
    return;
  }

  const abs = path.resolve(file);
  let text;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch (err) {
    console.log(`读取失败：${err.message}`);
    process.exitCode = 1;
    return;
  }

  const db = openDb();
  const usdCnyRate = Number(getMeta(db, 'usd_cny_rate')) || 7.2;
  const { events, errors, parsed, skipped } = parseImport(text, {
    file: abs,
    provider: args.provider,
    usdCnyRate,
  });

  let inserted = 0;
  let batchId = null;
  if (!args.dry && events.length) {
    batchId = createImportBatch(db, {
      fileName: path.basename(abs),
      provider: args.provider || '',
      parsed,
      skipped,
    });
    inserted = insertEvents(db, events, batchId);
    finishImportBatch(db, batchId, inserted);
  }

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          file: abs,
          batchId,
          parsed,
          skipped,
          inserted: args.dry ? null : inserted,
          dry: Boolean(args.dry),
          errors,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`文件: ${abs}`);
  console.log(`解析 ${fmt(parsed)} 行，跳过 ${fmt(skipped)} 行${errors.length ? `，问题 ${fmt(errors.length)} 条` : ''}`);
  for (const e of errors.slice(0, 5)) console.log(`  第 ${e.row} 行: ${e.reason}`);

  if (args.dry) {
    console.log('（dry-run，未写库）');
    return;
  }
  if (!events.length) {
    console.log('没有可导入的记录');
    return;
  }
  console.log(`批次 #${batchId} 入库 ${fmt(inserted)} 条，重复忽略 ${fmt(events.length - inserted)} 条`);
  console.log(`撤销: token-dashboard import --undo ${batchId}`);
}

function cmdConfig(args) {
  const db = openDb();
  const { settings } = loadPricing();
  const current = Number(settings.fxUsdToCny) || Number(getMeta(db, 'usd_cny_rate')) || 7.1;

  if (args['usd-cny'] != null) {
    const rate = Number(args['usd-cny']);
    if (!Number.isFinite(rate) || rate <= 0) {
      console.log('汇率需要是正数，例如 --usd-cny 7.25');
      process.exitCode = 1;
      return;
    }
    setMeta(db, 'usd_cny_rate', rate);
    saveSettings({ fxUsdToCny: rate, fxDate: new Date().toISOString().slice(0, 10) });
    console.log(`已更新 USD/CNY = ${rate}（展示层折算；历史原币金额不变）`);
    return;
  }

  console.log(`USD/CNY = ${current}（设定日期 ${settings.fxDate || '-'}）`);
  console.log('修改: token-dashboard config --usd-cny 7.25');
}

function cmdBackfill(args) {
  const db = openDb();
  const stats = backfillThinking(db);
  const tsStats = backfillMissingTs(db);
  if (args.json) {
    console.log(JSON.stringify({ ...stats, missingTs: tsStats }, null, 2));
    return;
  }
  console.log(`回填完成：扫描 ${fmt(stats.files)} 个文件 / ${fmt(stats.scanned)} 条含 thinking 记录，更新 ${fmt(stats.updated)} 行`);
  console.log(`补时间戳：${fmt(tsStats.scanned)} 条 ts=0 → 更新 ${fmt(tsStats.updated)} 行`);
  if (tsStats.updated > 0) {
    const rp = repriceAll(db);
    console.log(`重算费用：已计价 ${fmt(rp.priced)} ｜ 未计价 ${fmt(rp.unpriced)}`);
  }
}

function cmdReprice(args) {
  const stats = repriceAll(openDb());
  if (args.json) {
    console.log(JSON.stringify(stats, null, 2));
    return;
  }
  console.log(`重算完成：共 ${fmt(stats.total)} 条`);
  console.log(`已计价 ${fmt(stats.priced)} ｜ credit 真实计费 ${fmt(stats.credit)} ｜ 未计价 ${fmt(stats.unpriced)}`);
  console.log('价格来源分布:', JSON.stringify(stats.byConfidence));
}

function cmdWeb(args) {
  startServer({
    port: args.port || 7788,
    open: args.open !== false,
    syncOnStart: args.sync !== false,
  });
}

function startupDir() {
  return path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function runningPid() {
  try {
    const pid = Number(fs.readFileSync(DAEMON_PID, 'utf8').trim());
    return pidAlive(pid) ? pid : 0;
  } catch {
    return 0;
  }
}

function logLine(line) {
  const text = `[${new Date().toISOString()}] ${line}`;
  try {
    console.log(text);
  } catch {
    // 自启时无控制台，只写文件
  }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(DAEMON_LOG, text + '\n');
  } catch {
    // 日志写失败不影响同步
  }
}

function rotateLog() {
  try {
    if (fs.statSync(DAEMON_LOG).size > 5 * 1024 * 1024) {
      fs.renameSync(DAEMON_LOG, DAEMON_LOG + '.1');
    }
  } catch {
    // 首次运行没有日志文件
  }
}

function cmdDaemon(args) {
  const minutes = Math.max(1, Number(args.interval) || 15);
  const running = runningPid();
  if (running) {
    console.log(`守护进程已在运行（pid ${running}），无需重复启动`);
    return;
  }

  fs.mkdirSync(DATA_DIR, { recursive: true });
  rotateLog();
  fs.writeFileSync(DAEMON_PID, String(process.pid));

  const db = openDb();
  let timer = null;

  const once = () => {
    try {
      const cursor = loadCursor();
      const { insertedTotal, results } = runSync(db, ADAPTERS, cursor);
      saveCursor(cursor);
      const changed = results.filter((r) => r.inserted > 0).map((r) => `${r.name} +${r.inserted}`);
      logLine(insertedTotal ? `同步完成：新增 ${insertedTotal} 条（${changed.join('，')}）` : '同步完成：无新增');
    } catch (err) {
      logLine(`同步失败：${err?.message || err}`);
    }
  };

  const stop = (sig) => {
    if (timer) clearInterval(timer);
    try {
      if (Number(fs.readFileSync(DAEMON_PID, 'utf8').trim()) === process.pid) fs.unlinkSync(DAEMON_PID);
    } catch {
      // 已被清理
    }
    logLine(`收到 ${sig}，守护进程退出`);
    process.exit(0);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));

  logLine(`守护进程启动：每 ${minutes} 分钟增量同步（pid ${process.pid}）`);
  once();
  timer = setInterval(once, minutes * 60000);
}

function writeVbs() {
  const workdir = path.dirname(path.dirname(ENTRY));
  const content = [
    'Set sh = CreateObject("WScript.Shell")',
    `sh.CurrentDirectory = "${workdir}"`,
    `sh.Run """${process.execPath}"" ""${ENTRY}"" daemon", 0, False`,
    '',
  ].join('\r\n');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DAEMON_VBS, content, 'utf8');
  return DAEMON_VBS;
}

function macAgentPath() {
  return path.join(HOME, 'Library', 'LaunchAgents', `${MAC_LABEL}.plist`);
}

/** macOS LaunchAgent plist：登录时后台跑 daemon（增量同步），日志落 DATA_DIR/daemon.log */
function macAgentPlist() {
  const workdir = path.dirname(path.dirname(ENTRY));
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key><string>' + MAC_LABEL + '</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>' + esc(process.execPath) + '</string>',
    '    <string>' + esc(ENTRY) + '</string>',
    '    <string>daemon</string>',
    '  </array>',
    '  <key>WorkingDirectory</key><string>' + esc(workdir) + '</string>',
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><false/>',
    '  <key>ProcessType</key><string>Background</string>',
    '  <key>StandardOutPath</key><string>' + esc(DAEMON_LOG) + '</string>',
    '  <key>StandardErrorPath</key><string>' + esc(DAEMON_LOG) + '</string>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function cmdAutostart(args) {
  const mode = (args._[1] || 'on').toLowerCase();
  const isMac = process.platform === 'darwin';

  if (mode === 'off') {
    let removed = false;
    if (isMac) {
      // macOS：bootout 掉 LaunchAgent（必须先 unload，否则 KeepAlive 会把它拉回来）
      try {
        spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${MAC_LABEL}`], {
          encoding: 'utf8',
        });
      } catch {
        // 未加载
      }
      try {
        fs.unlinkSync(macAgentPath());
        removed = true;
      } catch {
        // 本来就没注册
      }
    } else {
      const target = path.join(startupDir(), STARTUP_NAME);
      try {
        fs.unlinkSync(target);
        removed = true;
      } catch {
        // 本来就没注册
      }
    }
    const pid = runningPid();
    if (pid) {
      try {
        process.kill(pid);
      } catch {
        // 进程可能刚退出
      }
    }
    try {
      fs.unlinkSync(DAEMON_PID);
    } catch {
      // 无 pid 文件
    }
    console.log(
      removed
        ? '已取消开机自启，并停止守护进程'
        : `未发现开机自启项${pid ? '，已停止守护进程' : ''}`,
    );
    return;
  }

  if (isMac) {
    const plist = macAgentPath();
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, macAgentPlist(), 'utf8');
    // 先 bootout 再 bootstrap，避免重复加载报错
    try {
      spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${MAC_LABEL}`], {
        encoding: 'utf8',
      });
    } catch {
      // 未加载
    }
    const r = spawnSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, plist], {
      encoding: 'utf8',
    });
    if (r.status !== 0) {
      // 老系统回退到 load -w
      spawnSync('launchctl', ['load', '-w', plist], { encoding: 'utf8' });
    }
    console.log(`已注册开机自启（LaunchAgent）：${plist}`);
    console.log(`后台同步间隔：15 分钟（改间隔：token-dashboard daemon --interval 30）`);
    console.log(`守护日志：${DAEMON_LOG}`);
    console.log('取消自启：token-dashboard autostart off');
    return;
  }

  if (process.platform !== 'win32') {
    console.log('开机自启目前只实现了 Windows 与 macOS。Linux 可手动把 `token-dashboard daemon` 加入登录脚本。');
    return;
  }

  const startup = startupDir();
  if (!fs.existsSync(startup)) {
    console.log(`未找到启动目录：${startup}`);
    process.exitCode = 1;
    return;
  }

  const vbs = writeVbs();
  const target = path.join(startup, STARTUP_NAME);
  fs.copyFileSync(vbs, target);

  if (!runningPid()) {
    try {
      fs.unlinkSync(DAEMON_PID); // 清理上次异常退出留下的 pid
    } catch {
      // 没有 pid 文件
    }
    // 经 explorer 外壳启动，避免隐藏进程被当前终端会话一并回收
    try {
      spawn('explorer.exe', [vbs], { detached: true, stdio: 'ignore' }).unref();
    } catch {
      spawn('wscript.exe', [vbs], { detached: true, stdio: 'ignore' }).unref();
    }
  }

  console.log(`已注册开机自启：${target}`);
  console.log(`后台同步间隔：15 分钟（改间隔：token-dashboard daemon --interval 30）`);
  console.log(`守护日志：${DAEMON_LOG}`);
  console.log('取消自启：token-dashboard autostart off');
}

function cmdReport(args) {
  const db = openDb();
  const month = monthPrefix(args.month);
  const like = `${month}%`;
  const days = dayTotals(db, like);
  const providers = providerDayTotals(db, like);
  const models = modelTotals(db, like);

  if (args.json) {
    console.log(JSON.stringify({ month, days, providers, models }, null, 2));
    return;
  }

  if (!days.length) {
    console.log(`${month} 暂无数据，先运行: npm run sync`);
    return;
  }

  const sum = (key) => days.reduce((acc, d) => acc + Number(d[key] || 0), 0);
  const { settings } = loadPricing();
  const fx = Number(settings.fxUsdToCny) || 7.1;
  const costCny = sum('cost_cny') + sum('cost_usd') * fx;

  console.log(`${month} 用量汇总`);
  console.log(`总 token ${fmt(sum('tokens'))} ｜ 新输入 ${fmt(sum('input_fresh'))} ｜ 输出 ${fmt(sum('output'))} ｜ 缓存读 ${fmt(sum('cache_read'))} ｜ 缓存写 ${fmt(sum('cache_write'))}`);
  console.log(`WorkBuddy credit ${sum('credit').toFixed(2)} ｜ 费用合计 ≈¥${costCny.toFixed(2)}（汇率 ${fx}，含估算；未计价部分不计入）\n`);

  console.log(`${pad('日期', 12)}${padStart('事件', 8)}${padStart('新输入', 12)}${padStart('输出', 10)}${padStart('缓存读', 12)}${padStart('总 token', 14)}`);
  console.log('-'.repeat(70));
  for (const d of days) {
    console.log(
      `${pad(d.day, 12)}${padStart(fmt(d.events), 8)}${padStart(fmt(d.input_fresh), 12)}${padStart(fmt(d.output), 10)}${padStart(fmt(d.cache_read), 12)}${padStart(fmt(d.tokens), 14)}`,
    );
  }

  console.log(`\n按工具`);
  console.log(`${pad('工具', 16)}${padStart('事件', 8)}${padStart('总 token', 14)}${padStart('credit', 10)}${padStart('费用≈¥', 12)}`);
  console.log('-'.repeat(62));
  for (const p of providers) {
    const pCny = Number(p.cost_cny || 0) + Number(p.cost_usd || 0) * fx;
    console.log(
      `${pad(p.provider, 16)}${padStart(fmt(p.events), 8)}${padStart(fmt(p.tokens), 14)}${padStart(Number(p.credit || 0).toFixed(2), 10)}${padStart(pCny.toFixed(2), 12)}`,
    );
  }

  console.log(`\nTop 模型`);
  for (const m of models) {
    console.log(`  ${pad(m.model, 28)}${padStart(fmt(m.tokens), 14)} tokens`);
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'help';

  if (args.help || cmd === 'help') {
    console.log(HELP);
    return;
  }
  if (cmd === 'web') return cmdWeb(args);
  if (cmd === 'daemon') return cmdDaemon(args);
  if (cmd === 'autostart') return cmdAutostart(args);
  if (cmd === 'status') return cmdStatus(args);
  if (cmd === 'sync') return cmdSync(args);
  if (cmd === 'import') return cmdImport(args);
  if (cmd === 'config') return cmdConfig(args);
  if (cmd === 'reprice') return cmdReprice(args);
  if (cmd === 'backfill') return cmdBackfill(args);
  if (cmd === 'report') return cmdReport(args);

  console.error(`未知命令: ${cmd}\n`);
  console.log(HELP);
  process.exitCode = 1;
}

main();
