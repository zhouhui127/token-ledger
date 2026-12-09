# Token Ledger · 本机 AI 工具 token 账本

本地优先的 Windows 桌面统计工具：采集本机 AI Agent 工具的每日 token 消耗，按版本化价格表做费用估算，
区分**精确 / 估算 / 订阅固定成本**三层账。数据 100% 留在本机（SQLite + JSON），无任何云端上传。

版本：v1.17.0（2026-12-08 **macOS 版本**：.pkg 安装包 + 菜单栏挂件 + LaunchAgent 自启 + 三平台 CI；
v1.16 开源发布；v1.13–1.15 按项目聚合 / 24 小时柱状图 / 缓存与分页提速）

## 安装 / 下载

**Windows（给朋友）**：下载 [Releases](./releases) 里的
`token-ledger-v*.zip` → 解压 → 双击 `install.cmd` → 自动装便携 Node、建桌面快捷方式、打开应用。
详见 [README-FRIEND.md](README-FRIEND.md)。

**macOS（给朋友）**：下载 Releases 里的 `TokenLedger-*.dmg`（或 `.pkg`）→ 双击安装 →
「应用程序」里出现 Token Ledger（首次若提示「无法验证开发者」，**右键点开 → 选「打开」**）。
zip 版（解压双击 `install.command`）也有。详见 [README-FRIEND-MAC.md](README-FRIEND-MAC.md)。

**自己跑（需 Node ≥ 22.15）**：

```bash
git clone https://github.com/zhouhui127/token-ledger.git
cd token-ledger
npm install          # 无第三方依赖，此步仅校验环境
node src/index.mjs web --open     # 起服务并打开窗口
node src/index.mjs autostart on   # 开机自启（后台增量同步）
```

数据默认落在 `%USERPROFILE%\.token-dashboard\`（可用环境变量 `TOKEN_DASHBOARD_HOME` 改）。
**纯本地、无账号、无遥测、不上传任何数据**。

## 许可证

[MIT](LICENSE) —— 随便用、随便改、商用也行。

## 覆盖范围

| 工具 | 采集方式 | 状态 |
|---|---|---|
| Claude Code | `~/.claude/projects/**/*.jsonl` | ✅ 已接入 |
| WorkBuddy | `~/.workbuddy/projects/**/*.jsonl`（含 subagents） | ✅ 已接入 |
| OpenClaw | `~/.openclaw/agents/*/sessions/`（活 jsonl + 明文归档 + zst 归档） | ✅ 已接入 |
| MiniMax Code | `~/.minimax/v2/sessions/YYYY/MM/DD/*/messages.jsonl` | ✅ 已接入 |
| DeepSeek Harness | `~/.dsh/sessions/**/session.vN.jsonl.zstd`（多帧追加） | ✅ 已接入 |
| ZCode | `~/.zcode/cli/db/db.sqlite`（model_usage 表） | ✅ 适配器就绪（首用自动入库） |
| Trae | DB 加密不可直采；**代理导入通道**（source=proxy，model 可能 unknown） | ✅ 导入通道 |
| 豆包 / 智谱清言 | 消费级客户端无本地 token 日志 | ❌ 裁决排除 |
| （范围外）Kimi Code / Codex CLI | 适配器保留，UI 标"范围外" | 数据保留 |

## macOS 版本（v1.17.0）

看板本身是 Node 写的，**核心跨平台**：8 个适配器全部用 `os.homedir()` 定位日志，
SQLite 用 Node 内置 `node:sqlite`，无任何平台相关依赖。macOS 版补的是**外壳层**：

| | Windows | macOS |
|---|---|---|
| 安装 | `install.cmd` → `%LOCALAPPDATA%\TokenLedger` | `TokenLedger.pkg` → `/Applications`（或 zip 双击 `install.command`）→ `~/Applications/TokenLedger` |
| 桌面形态 | 桌面/开始菜单快捷方式 → Edge app-mode 无框窗 | `.app` bundle + 桌面 `.command` → Chrome/Edge app-mode 无框窗（`open -na <App> --args --app=URL`） |
| 常驻小挂件 | WinForms 浮动卡片（真圆角/鼠标穿透/可拖动） | **Swift 菜单栏项**：菜单栏显示今日 token，点开看费用与环比（CI 用 `swiftc` 预编译成 `.app`，**用户机器不需要装 Xcode**） |
| 开机自启 | 启动文件夹 `TokenDashboardDaemon.vbs` | **LaunchAgent** `~/Library/LaunchAgents/com.tokenledger.daemon.plist`（`launchctl bootstrap`） |
| Node | ≥ 22.15，没有就装便携版 | ≥ 22.15，没有就装便携版（npmmirror 优先，nodejs.org 兜底），**不改动系统 PATH、不需要 sudo** |
| 数据目录 | `~/.token-dashboard` | `~/.token-dashboard`（同一套口径） |

- **自启必须用户明确同意**：安装脚本会当场问「是否注册开机自启」；pkg 静默安装则**默认不注册**，
  需要时用户自己执行 `node "/Applications/TokenLedger.app/Contents/Resources/app/src/index.mjs" autostart on`
- **不碰 Gatekeeper**：安装器不做任何 `xattr` 操作、不要求管理员权限。
  未公证的包首次打开被拦时，**右键点开 → 选「打开」** 即可（macOS 对未上架开源软件的正规路径）
- **CI 三平台矩阵**：`.github/workflows/ci.yml` 在 windows / macOS / Linux 上跑
  `npm run smoke:portable`（空数据目录也能跑，不依赖本机真实数据），
  macOS runner 额外编译 Swift 挂件、打 `zip` + `pkg`，并**实装一次真起服务**验证

```bash
npm run smoke:portable   # 跨平台冒烟（空库可用，CI 用）
npm run install:mac      # 在 macOS 上安装到 ~/Applications
npm run dist:mac         # 在 macOS 上打 zip + pkg（需 macOS 自带的 zip/pkgbuild）
```

## 桌面形态（v1.1.0）

双击桌面 / 开始菜单的 **Token Ledger** 图标 = 桌面应用体验：
启动器确保 web + daemon 在跑 → 经 explorer 委托打开 Edge/Chrome **app-mode 无浏览器边框窗口**。
零依赖零打包（不引 Electron/Tauri 构建链）；图标为品牌绿标。

```bash
npm run shortcut     # 安装桌面+开始菜单快捷方式与 app-window 快捷方式（含品牌图标）
npm run launch       # 命令行等价入口（--check 只确保服务不开窗；--no-browser 同）
```

快捷方式链路：`Token Ledger.lnk → wscript desktop/launch.vbs（隐藏控制台）→ scripts/launch.mjs
→ 服务自检/补启 → explorer desktop/app-window.lnk → msedge --app=http://127.0.0.1:7789`。
注意：node 直接 spawn 浏览器在受限会话下 GUI 委托不生效，故开窗走 explorer 委托（实测结论）。

## 每日维度与悬浮小窗（v1.5.0）

- **区间切换**：总览顶部 `本月 / 近 7 日 / 今日` 三档，KPI 与 24 小时图随之切换（`/api/range`）
- **环比行**（v1.12.0）：KPI 卡的 token / 费用 / 命中率下加环比（↑↓% vs 上月同期 / 上月），
  本月在进行中按同天数公平对比；费用环比含订阅固定成本
- **24 小时消耗图**（v1.10.0）：总览「每日消耗」卡改为按小时的柱状图 —— 选「今日」= 当天 24 小时，
  选「近 7 日 / 本月」= 该区间内每天同一时刻的合计；按 token 四分堆叠，可切费用（精确/估算）两色，
  「按工具筛选」作用在小时级；悬浮看该小时的四分/费用明细
- **日钻取**：点月历热力图任意一天 → 抽屉显示当日详情（四分拆分 / 分工具 / 24 小时分布 / 分模型 / 费用）
- **按项目聚合**（v1.13.0）：按工作目录统计 token / 费用。各工具记录的 `project_path` 语义不同
  （claude-code/codex-cli 是真实 cwd；WorkBuddy 是会话快照目录；deepseek-harness/openclaw 等未记录），
  故卡片分两层：项目排名 + 非项目来源单列，各档位之和 = 全量
- **桌面挂件（原生）**：桌面「Token Ledger 挂件」= 右上角置顶小挂件，
  **真圆角 + 圆角外完全透明**、**鼠标穿透**（不挡工作）、**不抢焦点**、不占任务栏/Alt-Tab，60s 自动刷新；
  三档尺寸 280×132 / 280×300 / 280×460（小/中/大），另有「(可点)」版本点击可打开主看板。
  注：卡片本体为实心（逐像素 alpha 需 DIB section，本机不可用），角外为真透明。
  实现：`src/widget/TokenLedgerWidget.cs`（C# WinForms，Windows 自带 csc 编译，零第三方依赖），
  数据取 `/api/mini.txt`（key=value 纯文本，免 JSON 依赖）。
- 优雅重启：`POST /api/restart`（服务更新后无需杀进程）

## 挂件可拖动（v1.9.0）

挂件不再固定在右上角：**拖动卡片顶部中央的「⠿」把手**即可自由摆放。

- **平时仍穿透**：整卡默认 `WS_EX_TRANSPARENT`，鼠标照常穿透到下面的窗口，不挡工作；
  仅当光标移到把手上时，运行时临时摘掉该标记让卡片接收鼠标，**移开即恢复穿透**。
  （实测：动态摘挂 `WS_EX_TRANSPARENT` 立即生效；透明父窗口的子控件收不到鼠标，故用把手区而非子控件。）
- **位置持久化**：拖完立即上报 `POST /api/widget {posX,posY}` → 落在 `settings.widget`，
  重启挂件自动恢复原位；多开实例互不干扰（各拖各的）。
- **一键复位**：看板「设置 → 挂件位置 → 复位到右上角」，服务端 `posSeq` +1，
  所有实例下一次轮询统一回到右上角。
- 实现要点：WinForms 中 `MouseClick` **先于** `MouseUp` 触发，故"拖过就不当点击"的标志
  不能在 `MouseClick` 里清（否则 `MouseUp` 判定不出拖动，位置不会上报）。

```bash
npm run dist        # 重新打包（zip 内含 desktop/token-ledger-widget.exe）
```

## 截图

| 总览 | 桌面挂件（小窗） |
|---|---|
| ![总览](docs/shot-overview.png) | ![挂件](docs/shot-widget.png) |

| 设置面板 | 模型对比 |
|---|---|
| ![设置](docs/shot-settings.png) | ![对比](docs/shot-compare.png) |

## 快速开始

```bash
# 环境：Node >= 22.5（用到 node:sqlite 与 zlib zstd），零外部依赖
npm run web          # 启动仪表盘 http://127.0.0.1:7789（默认自动开浏览器）
npm run daemon       # 前台守护进程（每 15 分钟增量同步）
npm run autostart    # 注册 Windows 开机自启（后台守护）
npm run autostart:off# 取消自启并停止守护
npm run sync         # 手动增量同步一次
npm run status       # 各工具检测状态与入库统计
npm run report       # 月度报表（--month YYYY-MM）
npm run reprice      # 按当前价格表全量重算历史费用（token 不动）
npm run backfill     # 回填历史 thinking token（CC 日志）
npm run import       # 手动导入 CSV/JSON（--template / --list / --undo）
npm run config       # 查看/设置 USD→CNY 汇率（--usd-cny 7.25）
npm run accept       # 适配器+价格体系验收（8 项）
npm run smoke        # Playwright UI 冒烟（84 项，需本机 chromium）
```

数据目录：`~/.token-dashboard/`（`usage.db` / `cursor.json` / `settings.json` / `prices.user.json` / `daemon.log` / `last-sync.json`）。
代码与数据分离：删库重扫可重建（dedupe_key 幂等），改价格只重算钱不动 token。

## 费用三层账（核心口径）

1. **精确层**：按量实付——协议价/官价计价的未覆盖订阅事件、未覆盖工具的 credit 折算。
2. **估算层**：等价按量参考——订阅覆盖月份的 token 消耗按官价折算（徽章「等价参考」）、
   占位价、工具自算成本兜底；订阅覆盖但无官价的事件标「订阅已覆盖」零成本。
3. **订阅固定成本**：月费单列（不混入 token 层）。订阅条目可声明 `covers`（覆盖工具）与
   `includedCredits`（月含额）；被覆盖工具的 credit 视为订阅+赠送配额消耗，边际 0。
   免费档订阅（如 ZCode 免费额度 ¥0）同样登记在 `covers` 里：其 token 层既不估也不计金额，
   标「订阅已覆盖」，分工具卡显示「订阅内免费额度 · 不计费」。

价格表：内置 `src/core/prices.default.json` + 用户覆盖 `prices.user.json`（同 id 覆盖），
每条带 `effectiveFrom/effectiveTo`（历史事件按事件日匹配版本，调价不回溯）、`source`、`confidence`
（contract/official/placeholder）、峰谷字段（`peakHours/peakInput/peakOutput`，按请求本地小时区分）。

**加载性能**（v1.14.0–1.15.0）：
- 总览 `/api/summary` 原 1.3–2.1s → 日常刷新 **8–11ms**（TTL 缓存 + detectLite 轻量探测 + 去冗余查询）
- 明细页 `/api/events` 原 170–508ms → **1–21ms**（加 ts/复合索引 + 精确日期用 `=` + INDEXED BY 强制最优索引）
- `/api/cache` 可查缓存命中率
展示层按手动固定汇率折 CNY（不接外部汇率接口）。
**未计价清单只列范围内工具**（Codex CLI / Kimi Code 为范围外，缺价属预期，不算欠价）；
模型改名时需补录旧名（如 `deepseek-flash` / `deepseek-v4-flash` 已按 `deepseek-v4.1-flash` 同价补录）。

## UI 视图

- **总览**：四分 token KPI、费用三层、缓存命中率、每日堆叠趋势（token/费用双模式）、
  10 工具状态卡、Top 模型、高消耗会话（点击开抽屉）、待计价提醒、采集健康告警
- **明细**：事件级筛选/分页/CSV 导出
- **价格表**：汇率与 credit 系数、订阅固定成本管理、生效价格表编辑、未计价模型一键补价
- **模型深度**：模型选择、缓存命中率趋势线、thinking 占比、会话成本排行
- **模型对比**：多选模型、可排序对比表（命中率/thinking/等价单价¥每M/订阅覆盖）、
  命中率与单价横条对比、token 构成 100% 堆叠、每日多模型折线
- 深/浅双主题（localStorage 持久化，默认跟随系统）
- **周报/月报导出**（API）：`/api/report.md?days|month` 生成 Markdown（总览/费用三层/分工具/Top 模型/每日/异常待办）；UI 入口已移除
- **预算告警**：月预算（口径=精确+估算+订阅月费），超支红告警、pace 超 15% 黄告警
- **本地备份/恢复**：zip（usage.db+设置+价格覆盖+游标，零依赖 store-zip）；恢复前自动留
  `*.pre-restore` 副本，恢复过程自动停/启守护

## 已知限制

- WorkBuddy credit 与 `workbuddy.db` turn 级对账偏差 ~3.7%（request 级 vs turn 级口径，量级校验通过）
- DeepSeek 高峰缓存命中价未公开核实，沿用空闲价（条目备注标明）
- 账户维度不做（日志无账户字段）；代理校验层不做（日志口径自洽，工程量大）
- OpenClaw 归档会被工具定期清理：同步频率需跑赢清理周期（`daemon --interval 5` 可加快）
- **macOS**：部分工具是 Windows 独占（WorkBuddy / ZCode / MiniMax Code / DeepSeek Harness），
  Mac 上装不了 → 采不到是预期行为，工具状态卡会标出来；
  桌面挂件在 macOS 上是**菜单栏形态**（Windows 是浮动卡片），形态不同但数据口径完全一致
- macOS 的 `.pkg` 未做苹果公证，首次打开需右键 →「打开」放行一次

详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 与 [docs/CHANGELOG.md](docs/CHANGELOG.md)。