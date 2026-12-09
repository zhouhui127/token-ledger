# Changelog

## v1.17.0 - 2026-12-08 (macOS 版本)

- **核心本来就跨平台**：8 个适配器全部用 `os.homedir()` 定位日志、SQLite 用 Node 内置
  `node:sqlite`、无平台相关依赖 —— macOS 版补的是**外壳层**
- **macOS 自启**：`autostart on/off` 支持 LaunchAgent
  (`~/Library/LaunchAgents/com.tokenledger.daemon.plist` + `launchctl bootstrap`/`bootout`)；
  原来的「只实现了 Windows」分支改为「Windows 与 macOS」（Linux 仍提示手动配置）
- **跨平台启动器**：`scripts/launch.mjs` 数据目录改用 `os.homedir()`（原先写死 `USERPROFILE`）；
  macOS 开窗用 `open -na "Google Chrome" --args --app=URL`（等价 Windows 的 app-mode），
  依次尝试 Chrome / Edge / Chromium / Brave，都没有则退回默认浏览器
- **跨平台挂件开关**：`src/server.mjs` 的 start/stop/running 按平台分流
  （Windows tasklist/taskkill，macOS pgrep/pkill + `desktop/macos/TokenLedgerWidget.app`）
- **macOS 菜单栏挂件**（新增 `src/widget/macos/TokenLedgerWidget.swift`）：Swift + AppKit，
  菜单栏显示今日 token，点开是菜单（今日 token / 费用拆分 / 较昨日环比 / 打开看板 / 退出），
  60s 轮询 `/api/mini.txt`；用 `swiftc` 编译成 `.app` 并做 ad-hoc 本地签名
  （**CI 上编译，用户的 Mac 不需要装 Xcode**）
- **macOS 安装器**（新增 `scripts/install-macos.sh` / `install-macos.sh` / `install.command`）：
  装到 `~/Applications/TokenLedger.app`（不需要 sudo、不污染系统 PATH）、
  桌面放 `Token Ledger.command`、Node 缺失时自动下便携版（npmmirror 优先，nodejs.org 兜底，
  逻辑收敛到 `scripts/ensure-node.sh`）
- **安全边界（重要）**：
  - 安装器**不做任何 `xattr` 操作**，不碰 Gatekeeper / quarantine，也不要求管理员权限；
    未公证的包首次打开被拦时，用户右键点开选「打开」即可
  - **开机自启属于登录持久化**，必须用户当场明确同意才注册：安装脚本会问一次，
    非交互环境（pkg 静默安装 / CI）一律跳过并告知后续如何自行开启
- **macOS 分发包**（新增 `scripts/make-dist-macos.sh`）：`token-ledger-mac-v*.zip`（解压双击
  `install.command`）+ `TokenLedger-*.pkg`（双击用「安装器」装进 /Applications）
- **CI 三平台矩阵**（新增 `.github/workflows/ci.yml`）：windows / macOS / Linux 跑
  `npm run smoke:portable`；macOS runner 额外编译 Swift 挂件、打 zip + pkg，
  并**实装一次真起服务**验证（`installer -pkg -target /` → 起服务 → curl /api/summary）
- **新增 `scripts/smoke-portable.mjs`**：跨平台冒烟，**空数据目录也能跑**（不依赖本机真实数据），
  在临时 `TOKEN_DASHBOARD_HOME` 里跑，26 项断言（接口 / 24 小时序列结构 / 适配器探测 /
  定价引擎 / mini.txt 载荷 / 首页渲染）；与 `smoke-ui.mjs`（深度 UI 断言，依赖真实数据）分工
- **修 engines 声明**：`node >=22.5` → `>=22.15.0` —— `zlib.zstdDecompressSync`
  （DeepSeek Harness 的 .zstd 归档）从 22.15 才有，22.5~22.14 会直接崩
- 文档：新增 `README-FRIEND-MAC.md`（Mac 朋友指南），README 补 macOS 对照表
- 冒烟：portable 26/26；原有 UI 冒烟 84/84

## v1.16.0 — 2026-12-03（开源发布准备）

- **新增 MIT LICENSE**，README 补「安装 / 下载」与「许可证」章节
- **隐私脱敏**（对外分享前逐项排查）：
  - 页脚原先直接打印数据库绝对路径（含 Windows 用户名）→ 改为只显示目录名 `~/usage.db`
  - 4 张文档截图全部从**脱敏演示库**重截（`demo-user` / `demo-project-*`），无真实路径残留
  - 文档截图工具链：挂件是分层窗口（LAYERED），`CopyFromScreen` / `BitBlt+CAPTUREBLT` 都只能抓到
    后面的窗口 → 挂件新增 `--shot <path>`，直接用同一套 `DrawContent` 自绘离屏导出 PNG（所见即所得）
- **仓库卫生**：包名 `token-dashboard` → `token-ledger`；版本对齐 1.16.0；补 `license` 字段；
  删除指向已移除文件的 `npm run launch:mini` 脚本项；`.gitignore` 排除 `dist/`
- 全量扫描：跟踪文件 + 完整 git 历史（37 次提交）均无用户名 / 路径 / 账号 / 密钥残留
- 冒烟 84/84

## v1.15.0 — 2026-12-02（明细页分页优化：300ms → 7ms）

- 需求：明细页深翻页 508ms → 优化
- **实测定位**：根因不是 OFFSET 分页，是 **缺 ts 索引** —— `ORDER BY ts DESC` 无索引
  → 每次全表排序（连 offset=0 也要 321ms）
- **修法 1：加索引**（`migrate()`）
  - `idx_usage_ts`（ts DESC）—— 无筛选时走 ts 索引反向遍历（321ms → 21ms）
  - `idx_usage_provider_ts` / `idx_usage_model_ts` / `idx_usage_day_ts` —— 筛选+排序复合索引
    （provider 筛选 338ms → 8ms）
- **修法 2：精确日期用 `day = ?`**（走 `idx_usage_day_ts`，0.2ms）而非 `day LIKE ?%`
  （LIKE 前缀不走索引 → 全表扫 96k 行，57ms）
  月份（YYYY-MM）改用范围匹配 `day >= ? AND day < ?`
- **修法 3：INDEXED BY 强制索引** —— planner 对 `ORDER BY ts DESC LIMIT 50` 选错索引
  （选了 day 索引 + TEMP B-tree 排序 42ms），强制走 ts 索引反向遍历 + 过滤（2.4ms）
  根据筛选条件自动选最优索引：provider → `idx_usage_provider_ts`，model → `idx_usage_model_ts`，
  精确日期 → `idx_usage_day_ts`，其余 → `idx_usage_ts`
- **修冒烟断言竞态**：WB 等价参考断言 → 先触发 reprice（daemon 刚入库的新事件 confidence 为 null）；
  提示条断言 → 补齐 7 个告警条件（原只查 3 个，漏了同步过期/解析失败/归档缺失）
- **效果（实测）**：全场景 **1–21ms**（原 170–338ms）；CSV 导出 917ms（100k 行，含网络传输）
- 冒烟 84/84；验收 11/11

## v1.14.0 — 2026-12-02（总览加载加缓存：1.3s → 10ms）

- 需求：总览（/api/summary）加载太慢 → 加缓存
- **实测定位**（不猜，逐块计时）：
  - 适配器 `detect()` ×8 = **282ms** —— 每个都全量递归遍历目录树（workbuddy 271 文件 / kimi 262），
    只为算一个文件数
  - DB 聚合 19 条查询 = **~570ms** —— 加索引**无效**（瓶颈是 96k 行的分组聚合本身，不是索引扫描）
  - 前端渲染 = **3ms**（DOM 才几十 KB、几十行）—— 原先怀疑的"渲染慢"被排除
- **优化 1：TTL 缓存**（新增 `src/core/cache.mjs`）
  - summary / range 按查询键缓存（TTL 90s）、价格表缓存、detect 缓存（TTL 120s）
  - **TTL 必须 > 前端 60s 自动刷新周期**，否则每次自动刷新都穿透缓存（等于没加）→ 取 90s
  - 主动失效钩子：改价格表 / 改设置 / 手动同步 / 重算费用 / 导入撤销 → 立即作废
  - **守护进程同步后自动失效**：用 last-sync.json 的 mtime 当"数据版本号"，变了就清缓存
    （否则新同步的数据要等 TTL 到期才可见）
- **优化 2：detectLite 轻量探测**（8 个适配器）
  - 找到第一个匹配文件就停：**82ms → 0.7ms**（全量计数 vs 早退）
  - 新增 `hasFileByExt()`（core/fs-walk.mjs）
  - UI 状态卡不需要精确文件数（detail 仅作悬浮提示）→ 用轻量版
- **优化 3：去掉没人消费的重复查询**
  - `hours` 字段：原先单独跑一条 provider×星期×小时 的 GROUP BY（52ms）→ 从 hourSeries 推导
  - `prev` 字段：v1.12.0 起前端改用 mom 环比，prev 已无人消费 → 移除
- **效果（实测）**：日常加载/自动刷新 **1297–2100ms → 8–11ms**；冷启动（换月份键）974ms；
  价格表页 298ms → 3–12ms
- **缓存正确性已验证**：加 ¥100 订阅 → summary 立刻反映（说明失效生效）；还原 → 立刻反映；
  热缓存两次读完全一致
- 新增 `/api/cache` 端点（查命中率）
- 冒烟 84/84（新增 1 条缓存断言）；验收 11/11

## v1.13.0 — 2026-12-02（按项目维度聚合）

- 总览新增「按项目聚合」卡：按工作目录统计 token / 费用，回答"哪个项目最烧 token"
- **关键：各 provider 的 project_path 语义不同，不能一锅端当"项目"**
  - claude-code / codex-cli → 真实 cwd ✅ 有项目意义
  - workbuddy → **会话快照目录**（`…\WorkBuddy\<时间戳>`）❌ 非项目（本机占 64.7% token）
  - kimi-code → 混合（部分真路径 / 部分 Open Design UUID 命名空间）
  - deepseek-harness / openclaw / minimax-code / trae → 未记录路径
  - 故新增 `src/core/project-path.mjs`：归一化路径 + 分类为
    project（真实项目）/ home（用户主目录）/ other（会话·临时·工具内部目录）/ nopath（未提供）
- 卡片**分层如实呈现**：项目排名区（带占比条）+ 分隔行 + 非项目来源单列，
  各档位 token 之和 = 全量（冒烟断言锁住口径自洽）
- 卡片脚注说明覆盖范围与缺口，避免"看起来只有 5% 数据"的困惑
- **修 bug**：`lastDayOf()` 返回完整日期，却被我又拼一次 `YYYY-MM-` 前缀 →
  边界成 `2026-11-2026-11-30`，字符串比较把 11-16 及以后全排除（summary 与 range 口径不一致）
- **修冒烟断言过期**：「提示条 ≥1 条」原本靠"未计价/credit 未设系数"撑着，
  这两个问题 v1.11 已修 → 条件不再成立。改为按状态断言（有条件则 ≥1，无条件则 0）
- 数据层新增 `projectTotals(db, from, to)`（按 project_path × provider 聚合，带 token 四分与费用原币）
- 冒烟 83/83（新增 4 条：项目表渲染 / 分类含真实项目与非项目档位 / 各档位之和=全量 / 提示条按状态渲染）；验收 11/11

## v1.12.0 — 2026-12-01（环比行：上月同期对比）

- **环比行**（v1.12.0）：总览 KPI 卡的 token / 费用 / 缓存命中率三项下加环比指示
  （↑/↓/→ + 百分比 + 上月数值）。
- **公平对比口径**：本月在进行中 → 对比"**上月同期**"（同样天数）；历史月 → 对比上月整月。
  跨月时"本月"只有 1 天，直接和上月整月比不公平 → 按同样天数取上月区间。
- 费用环比包含订阅固定成本（精确 + 估算 + 月费），完整反映"花钱多少"。
- 颜色语义：费用 ↑=红（花钱多）、↓=绿（花钱少）；命中率 ↑=绿（缓存用得好）；token 中性灰。
- 服务端 `/api/summary` 新增 `mom` 字段（label / from / to / totals / cost / subscriptionMonthlyCny）。
- 冒烟 80/80（新增 2 条环比断言）；验收 11/11

## v1.11.1 — 2026-12-01（免费额度订阅不计费 + 修跨月模型深度页退化）

- **免费额度订阅不计费**（某工具的免费档，登记为 `sub-<tool>-free`，¥0，covers=[该工具]）：
  覆盖工具的模型若官方按量价未公布，走 `covered` 分支
  → GLM-5.4 官方按量价未公布，走 `covered` 分支：token 层不估、**不计入任何金额**，
  且从"未计价"清单消失（该 SQL 已排除 `covered`）
  → 范围内未计价模型**清零**（此前只剩 glm-5.4 21 条）
- **分工具卡文案区分"免费"与"等价参考"**：订阅覆盖且无费用/额度消耗 → 显示
  「订阅内免费额度 · 不计费」；有官价折算的才显示「（订阅内等价参考）」
- **修跨月模型深度页退化**：跨月后当前月数据仅 1 天 → 命中率折线只有 1 个点 →
  polyline 的 bbox 面积为 0 → 元素被判为不可见（截图与自动化断言都受影响）。
  修法：单点时补一个微小 y 差使 bbox 宽高均 > 0；并在数据 < 2 天时自动回退到该模型
  有数据的最近月份 + 页面提示（`#mMonthNote`）
- **修冒烟断言脆性**：「暂不做/排除工具」原断言依赖当月恰好有 Trae 数据
  （Trae 20 条在 2026-11）→ 改为按当月是否有 Trae 数据分别断言
- 冒烟 78/78（新增 6 条：deepseek 补价 / 未计价清单口径 ×2 / 范围内无未计价 /
  ZCode 订阅已登记 / 未计价列表空态）；验收 11/11

## v1.11.0 — 2026-12-01（补 deepseek 旧模型名价格 + 修未计价清单口径）

- **补价**（用户确认）：`deepseek-flash` 按 `deepseek-v4.1-flash` 同价补录
  （¥1/¥4/缓存读¥0.02，峰谷高峰 2/8，9:00-12:00 & 14:00-18:00）
  → 该模型 2026-09 有 10364 条 / 21.6 亿 token 此前完全未计价，9 月精确费用 ¥3.95 → ¥160.79
- **补价**：`deepseek-v4-flash`（2026-08 旧名，官方已退役并路由到 V4.1-Flash）同价补录
- **修未计价清单口径**：清单混入范围外工具（Codex CLI / Kimi Code）与已覆盖订阅的模型，
  导致"欠价"清单失真。db 层新增 `OUT_OF_SCOPE_PROVIDERS`（codex-cli / kimi-code），
  `unpricedModels` / `rangeUnpriced` / `distinctModels(inScopeOnly)` 均排除之
  → 范围内真正欠价的只剩 `glm-5.4`（21 条，ZCode）
- **修跨月模型深度页退化**：跨月后当前月数据仅 1 天 → 命中率折线只有 1 个点 →
  polyline 的 bbox 面积 0 → 元素被判为不可见（截图与自动化断言都受影响）。
  修法：单点时补一个微小 y 差使 bbox 宽高均 > 0；并在数据 < 2 天时自动回退到该模型
  有数据的最近月份 + 页面提示（`#mMonthNote`）
- **修冒烟断言脆性**：「暂不做/排除工具」原断言依赖当月恰好有 Trae 数据
  （Trae 20 条在 2026-11）→ 改为按当月是否有 Trae 数据分别断言
- 全量 reprice：未计价 14100 → 3008 条（其中 2987 条为范围外工具，本就不该计价）
- 冒烟 76/76（新增 4 条：deepseek 补价 / 未计价清单排除范围外 ×2）；验收 11/11

## v1.10.1 — 2026-11-30（移除导出周报/月报按钮）

- 用户认为目前没用 → 移除总览 24 小时图卡片头的「导出周报」「导出月报」按钮及 click 绑定
- 后端 `/api/report.md` 与 `core/report-md.mjs` **保留**（冒烟仍测接口、验收仍测核心函数），未来需要时可再挂 UI 入口

## v1.10.0 — 2026-11-30（总览「每日消耗」改为 24 小时柱状图）

- 需求：把总览的每日消耗趋势改成**当天 24 小时消耗**的柱状图
- **跟随区间**（用户确认）：选「今日」= 当天 24 小时；选「近7日/本月」= 该区间内每天同一时刻的合计
- **按 token 类型堆叠**（四分色板），费用模式仍切精确/估算两色；「按工具筛选」chips 保留并作用在小时级
- 数据层新增 `hourSeries` / `hourSeriesRange`（`hour × provider × cost_estimated` 分组，
  带 token 四分 + 费用两分），服务端 `foldHourSeries` 折成 **24 条并补齐 0–23 点**（缺失小时补零）
- 新增字段：`/api/summary` 与 `/api/range` 均下发 `hourSeries`（前端 `state.view.hourSeries`）
- 卡片改标题「24 小时消耗」，副标题「按 token 类型堆叠」，x 轴 00–22 每 2 点一刻度，悬浮显示该小时四分/费用明细 + 区间口径说明
- **日钻取改走月历热力图**（趋势图已无按天柱）：点热力图格子 → 当日详情抽屉
- **布局修复**：卡片头 flex 行里 chips 的 `margin-left:auto` 会把标题挤到换行（"24 小时消/耗" 断行）→
  标题与副标题包进 `.hd-t` 不可压缩组，chips 取消 `margin-left:auto`（`.card-h .chips { margin-left: 0 }`），
  `.card-h` 允许换行，标题与副标题 `white-space: nowrap`
- 冒烟 72/72（新增 24 小时图柱数 / 00 点刻度断言；原按天柱断言改为小时柱）；验收 11/11

## v1.9.0 — 2026-11-30（桌面挂件可拖动 + 位置持久化）

- 需求：桌面小窗不要固定在右上角，可自由拖动摆放
- **拖动实现**（`src/widget/TokenLedgerWidget.cs`）：
  - 整卡默认带 `WS_EX_TRANSPARENT`（鼠标穿透）→ 收不到鼠标事件，无法直接拖；
    故卡片顶部画「⠿」**把手区**，光标移入把手时**运行时摘掉** `WS_EX_TRANSPARENT` 让卡片接收鼠标，
    按下即可拖动整卡，移开/拖完**挂回**恢复穿透 → 平时照常不挡桌面
  - 探针实测三条关键事实：① 现状确实穿透 ② 动态摘挂 `WS_EX_TRANSPARENT` 立即生效
    ③ **透明父窗口的子窗口收不到鼠标** → 抓手区方案优于子控件方案
- **位置持久化**：拖完 `POST /api/widget {posX,posY}` → `settings.widget.posX/posY`；
  重启挂件自动恢复原位；`mini.txt` 新增 `posx/posy/posseq` 三行下发
- **多开实例互不干扰**：拖动上报**不**动 `posSeq`（否则其它实例会被一起拽走）；
  `posSeq` 只在"复位位置"（posX/posY 置空）时 +1，作为全实例回右上角的信号
- **看板**：「设置 → 挂件位置」显示自定义坐标 + 「复位到右上角」按钮
- **踩坑**：WinForms 中 `MouseClick` **先于** `MouseUp` 触发 —— "拖过就不当点击"的标志若在
  `MouseClick` 里清，`MouseUp` 就判定不出拖动 → 位置永远不上报（表现为"能拖但不记位置"）
- **踩坑**：挂件进程是 system-DPI-aware（`SetProcessDPIAware`），`GetCursorPos`/`GetWindowRect`
  是物理像素，但 **`ScreenToClient` 返回另一套坐标空间**（实测客户区坐标完全错位，如 -1258,991）
  → 命中判定一律用「光标物理坐标 − 窗口物理矩形」自行换算，不用 `ScreenToClient`/`e.Location`
- **踩坑**：`settings` 是浅合并，文件里的 `widget` 会整体覆盖默认对象 →
  `loadPricing` 里单独补齐 `settings.widget` 合并，老用户才不会丢 `posX/posY/posSeq`
- 冒烟 71/71（新增 3 项：位置上报落库 / mini.txt 下发位置 / 位置可复位）；验收 11/11

## v1.8.3 — 2026-11-25（修圆角形状：GDI+ 圆弧角度错位）

- 根因：**GDI+ 圆弧起始角错了一格**（左上应 180° 起扫 90°，我写成 90°）→ 路径自交，
  卡片被画成楔形 + 对角线（用户看到的"倾斜"就是这个）
- 窗口形状改用 **Win32 原生 `CreateRoundRectRgn` + `SetWindowRgn`**（设备像素、OS 级裁剪）：
  角外真正透明、无色键光晕；GDI+ 路径仅用于画卡片描边
- 调试招数（可复用）：**把控件自己画的位图 dump 出来**（DrawToBitmap→PNG）看，
  绕开屏幕合成链，直接判断"是画错还是合成错"——这次一次定位
- 注：本机 `CreateDIBSection` 恒返回 0 → 逐像素 alpha 半透明仍不可用，卡片本体为实心

## v1.8.2 — 2026-11-25（挂件真圆角 + 角外透明）

- 按用户要求把小窗从"实心矩形"改为**真圆角 + 圆角外完全透明**（能看透背景）
- 实现：TransparencyKey 色键（角外整片键色→透明）+ 卡片**硬边填充**（关抗锯齿；
  否则边缘是键色与卡片色的混合值，既不等于键色也不等于卡片色 → 留一圈紫晕）
- 探明并规避的三个坑（本机实测）：
  ① **CreateDIBSection 恒返回 0**（内存 DC / 屏幕 DC、经典参数均失败）→ 逐像素 alpha 半透明不可用，
     卡片本体只能实心（角外透明已满足需求）
  ② **Form.Region 在 200% DPI 下坐标空间错位** → 形状倾斜变形，故弃用 Region 改色键
  ③ 色键方案的抗锯齿边缘 → 紫晕，靠硬边填充消除
- 清理 layered 方案残留代码（P/Invoke/结构体/诊断钩子）；冒烟断言改为稳定不变量（置信度合法 + 费用在估算层）

## v1.8.1 — 2026-11-27（修"点图标疯狂弹黑框 + 十几秒才开"）

- 根因一：node/powershell/tasklist/taskkill 等**控制台子进程缺 `windowsHide`** → 每次子进程新分配一个黑控制台
  （已全量补齐：launch.mjs / server.mjs 的 tasklist+taskkill+恢复流程+浏览器启动 / accept 脚本）
- 根因二：launch.mjs 里 `spawnSync(powershell set-window-icon.ps1)` **现场编译 C# 要 5–10 秒**且可见控制台
  → 改为「仅挂件启用时才跑 + 隐藏窗口 + 异步不阻塞开窗」
- 就绪探测从 HTTP /api/summary 改为 **TCP 端口直连**（毫秒级，不受聚合查询耗时影响）
- 守护进程已在跑则不再重复拉起（少一个进程、少一次闪现）
- 效果：启动 10–15s → **0.74s**，无黑框

## v1.8.0 — 2026-11-27（月历热力图 + 一键验收 + 截图入仓）

- 总览新增**月历热力图**：每格当日 token 强度（周一为首列），点格子直接打开当日详情抽屉
- `npm run verify` = accept + smoke 一键验收（当前 68/68）
- 精选截图入仓并挂到 README（总览/挂件/设置/对比）
- 备注：挂件"登录自启"开关属登录持久化机制，待用户明确授权后再做

## v1.7.2 — 2026-11-27（小窗：底部 24h 迷你图 → 右侧近 5 小时曲线）

- 按用户要求移除小窗底部 24h 迷你柱图，改为**右侧近 5 小时曲线**（平滑曲线 + 面积填充 + 端点圆点 + "近5小时"标注）
- 布局重排：左列大数/环比（环比回到大数下方），右侧 76×52 曲线区，四分条全宽，费用/更新时间末行
- 中/大档布局不变

## v1.7.1 — 2026-11-27（小窗加小时迷你图）

- 小窗 280×132 内新增 24h 迷你柱图（带基线 + 峰值小时标注）
- 为腾出空间：环比改为与大数同行右对齐、四分条上移、费用/更新行下移
- 中/大档布局不变；冒烟 66/66

## v1.7.0 — 2026-11-27（挂件三档 + 布局重设计）

- **新增中档**：尺寸三档统一宽度 280（贴右缘成一列）：小窗 280×132 / 中窗 280×300 / 大窗 280×460
- **大窗布局重新设计**（不再是把宽版挤压）：分区细线 + 费用卡两行（金额 + 精确/估算拆分）+
  24h 图带基线与峰值标注 + Top 工具条形榜
- 中档：概览 + 图例 + 费用卡 + 24h 迷你图；小窗保持单行精简
- 头部统一带日期（时间进头部，避免贴底被裁）；费用金额与拆分行间距修正
- 服务端 size 校验接受 small/medium/large；设置面板三枚尺寸 chip；冒烟 66/66

## v1.6.1 — 2026-11-27（大窗改竖版）

- 用户反馈大窗要"竖的长方形"：宽版 520×320 → **竖版 280×400**（窄而高）
- 窄宽度布局重排：四分图例改 2×2 两列、费用行下移、24h 柱图加高、Top 工具条宽度适配
- 设置面板选项文案同步；挂件尺寸切换实测 30s 内自应用生效

## v1.6.0 — 2026-11-27（设置面板：挂件开关 / 置顶模式 / 尺寸）

- 看板顶栏新增 ⚙ 设置按钮 → 面板三组设置：桌面挂件 开启/关闭、置顶方式 始终置顶/普通桌面窗口、尺寸 小窗 300×132 / 大窗 520×320
- 服务端 /api/widget GET/POST：设置落 settings.json(widget.enabled/topmost/size)；
  关闭 → 结束挂件进程；开启 → 未运行则自动拉起
- 挂件自应用设置：每 30s 轮询 mini.txt（新增 enabled/topmost/size/hours/tools 行），
  开关→退出、置顶→切 TopMost、尺寸→改尺寸重绘，改设置无需重启挂件
- 大窗新增内容：四分图例（含数值）、费用拆分（精确/估算）、24 小时分布柱图、Top 工具条形榜
- 冒烟 66/66（新增设置接口/面板/选项完整性/保存生效 4 项）；修正过时的 CC 断言（11 月前段未覆盖期确有精确价）

## v1.5.2 — 2026-11-27（挂件渲染修复：零缺口）

- 用户反馈"两边有缺口显示不完整"：排查后确认**渲染本身是对的**——缺口是圆角外的透明区
  透出了后面的窗口（当时恰好是深色 Edge 应用窗，看着像卡片被切）
- 改为**实心不透明卡片**（去掉 TransparencyKey 色键透明）：背景零外露，视觉无缺口
- 排障过程沉淀（Windows 透明窗三条教训）：
  ① Form.Region 在 200% DPI 下与客户区坐标空间错位 → 会切出斜边缺口，慎用
  ② UpdateLayeredWindow + GDI+/DIB 组合易出黑块，且 pptDst 是**屏幕坐标**（传 0,0 会把窗搬到左上角）；
     CreateCompatibleDC/DeleteDC 在 **gdi32.dll** 不是 user32.dll（写错→启动即崩，且 winexe 会静默吞异常，
     必须挂 Application.ThreadException 落盘才能诊断）
  ③ TransparencyKey 与抗锯齿文本相撞出色边 → 文字要画在卡片色上，不要画在键色上
- 顺带：字号自适应（FitFont）防长数字溢出卡片；日期/时间右对齐

## v1.5.1 — 2026-11-27（原生桌面挂件替换 Edge 小窗）

- 用户反馈 Edge app-mode 小窗形态不对 → 改为**原生 WinForms 挂件**（C#，Windows 自带 csc 编译，零第三方依赖）：
  无边框圆角卡片、鼠标穿透(WS_EX_TRANSPARENT)、不抢焦点(WS_EX_NOACTIVATE)、不占任务栏(WS_EX_TOOLWINDOW)、
  右上角贴边、60s 轮询刷新；两个桌面快捷方式：穿透版 / 可点版(点击开主看板)
- 服务端新增 /api/mini.txt（key=value 纯文本）供挂件读取，免 .NET 侧 JSON 解析
- 关键坑：**DPI-aware 进程里 pt 字号已随 DPI 放大，不能再乘 scale**（否则文字双倍溢出）；
  TransparencyKey 与抗锯齿文本相撞出品红边纹 → 改用 Region 裁圆角（无键控）
- 无清单 exe 才能 SetProcessDPIAware 成功（PowerShell 宿主有清单声明 → 200% 下文字糊/尺寸减半）
- 移除 Edge 小窗实现（launch-mini/position-mini/7790 第二监听），保留 /mini 网页迷你页

## v1.5.0 — 2026-11-27（每日维度 + 桌面悬浮小窗）

- 每日维度：/api/day（当日四分+分工具+24h分布+分模型+费用）、/api/range（任意区间汇总）、
  /api/mini（小窗紧凑载荷，30s 缓存）；总览加「本月/近7日/今日」区间切换
- 日钻取：趋势图点任意一天 → 抽屉显示当日详情（复用现有抽屉组件）
- 桌面悬浮小窗：src/web/mini.html 独立精简页 + /mini 路由 + launch-mini.mjs +
  position-mini.ps1（右上角定位 + HWND_TOPMOST + SWP_NOACTIVATE）+ 桌面「Token Ledger 小窗」快捷方式
- 主进程同端口组：7789（主看板）/ 7790（小窗）双监听同路由
- POST /api/restart 优雅重启（避免外部按 PID 杀进程）
- 关键技术结论（Chromium/Windows）：
  ① **同 origin 的 --app 会被并入已有 app 窗口开标签页**→小窗必须用独立 origin(端口)
  ② PowerShell 进程 DPI-unaware，SetProcessDPIAware 在有清单声明时失败→按 GetDpiForWindow
     比例把虚拟化工作区换算成物理像素（200% 机器差一半）
  ③ 窗口标题含中文时 FindWindowW 精确匹配对编码敏感→标题里放 ASCII 标记再匹配
  ④ Edge --window-size 被忽略，必须用 SetWindowPos 改尺寸
  ⑤ 最小化窗口 SetWindowPos 会停在 -16000,-16000→先 ShowWindow(SW_RESTORE)
- 验收：冒烟 62/62（新增日聚合/区间聚合/小窗接口/区间切换/日钻取/小窗页渲染 6 项）、验收 11/11

## v1.4.1 — 2026-11-25（升级生效修复）

- **install.ps1 升级场景先停旧 web + 旧守护再启新**：此前覆盖文件后 autostart/launch
  见"已在跑"跳过，朋友升级后仍跑旧代码直到重启电脑；升级 e2e 验证服务确实换代码
- node 检测加固：用 Get-Command 全路径调版本探针 + try/catch（偶发 PATH 解析差异走便携兜底）
- 数据目录 ~/.token-dashboard 不受安装影响；跨版本 schema 自动迁移（v1.2→v1.4 加 thinking 列）

## v1.4.0 — 2026-11-25（跨模型对比视图）

- 第五视图「模型对比」：多选模型 chips（去重 model×provider 分组重复）+ 可排序对比表
  （请求/token/命中率/thinking/费用/等价单价¥每M/订阅覆盖徽章）
- 三张对比图：缓存命中率横条、等价单价横条（订阅覆盖=等价参考标注）、token 构成 100% 堆叠
- 每日 token 多模型折线（12 色循环 + 图例）
- /api/compare?month&models 聚合接口；模型深度页选择器同步去重
- 冒烟 55/55（对比表/图/排序/多选联动）；验收 11/11
- 测试基建：订阅基线动态计算（防探针残留）；kSubs 更新条件等待（loadSummary 含目录扫描耗时）

## v1.3.0 — 2026-11-25（DeepSeek Harness 接入）

- 新增 DeepSeek Harness 适配器：~/.dsh/sessions/**/session.vN.jsonl.zstd
  **多帧 zstd 追加写**（按帧魔数增量切分，尾部不完整帧留待下次）；
  口径实测 Anthropic 语义（total=input+output+cacheRead）；usage 在 data.usage；
  同目录 v3/v4 共存只读最高版本（迁移副本防双计）+ sync 内 seen 双保险；
  首扫 11,092 事件 / 22.85 亿 token（deepseek-flash 主力）
- UI 工具状态卡纳入 DeepSeek Harness；验收 10/10、冒烟 48/48
- Trae 复核：database.db 与 Local Storage/config.db 均加密、无明文 usage 日志、
  snapshot 仅代码快照 → 直采不做（密钥提取不做：政策与脆弱性）；
  **发现代理导入通道已有数据**（source=proxy，20 条，model unknown）→ 状态卡纳入 Trae（导入通道标签）
- 一键周报/月报 Markdown 导出（core/report-md.mjs，/api/report.md?days|month）
- 预算告警：settings.budgetCny；超支红/pace 超 15% 黄；KPI 徽章 + 告警条
- 本地备份/恢复：零依赖 store-zip（core/zip.mjs CRC32 校验）；/api/backup、/api/restore
  （白名单+SQLite 魔数校验+pre-restore 副本+自动停启守护）；恢复 e2e 89,813 事件无损
- qwen 价格正则扩别名族 ^qwen4(\.0)?-max(-preview)?$（实测日志别名漂移 qwen4-max/qwen4.0-max-preview）
- 验收 11/11、冒烟 51/51；冒烟竞态坑：含全量重算的 POST 耗时数秒→条件等待取代固定 sleep

## v1.2.0 — 2026-11-24（便携分发包）

- install.cmd/install.ps1 一键安装（检测/npmmirror 下载便携 Node → 固定目录 → 快捷方式 → 自启 → 开窗）
- scripts/uninstall.ps1 卸载器；README-FRIEND.md 朋友指南
- scripts/make-dist.mjs：git archive 排除个人 CHANGELOG → dist zip（个人数据本在仓库外）
- 安装/卸载本机临时目录 e2e 后恢复主仓库指向；install.cmd 不带 ExecutionPolicy Bypass

## v1.1.0 — 2026-11-24（桌面形态）

- 裁决：app-mode 窗口 + 快捷方式路线（零依赖；本机无 Rust 排除 Tauri；Electron 打破零依赖排除）
- `scripts/launch.mjs` 启动器：web/daemon 自检补启 + explorer 委托 app-window.lnk 开无框窗口
  （--check / --no-browser 模式）；node 直接 spawn 浏览器 GUI 委托不生效的实测坑已绕开
- `scripts/install-shortcut.ps1`：桌面 + 开始菜单快捷方式（wscript 隐藏控制台）+ 品牌 ICO
  （纯 python 生成 32x32）；ps1 需 UTF-8 BOM（PS 5.1 无 BOM 按 GBK 读中文注释会吞行）
- npm run launch / shortcut；README 桌面形态章节；验收新增启动器 --check 项

## v1.0.0 — 2026-11-24（收尾固化）

本日完成从"收编旧 daemon"到"功能闭环 + 资产固化"的全部工作：

### 收编与迁移
- 项目从 Trae CN 工作区缓存迁至 `D:\WorkSpace\code\token-dashboard`；合并并行会话新增功能
  （会话明细/CSV 导出/config）；旧守护进程优雅停止后从新路径恢复自启
- 硬编码 USD 占位价 → 版本化价格表（原币双列 + effectiveFrom + source/confidence + 用户覆盖 + 峰谷字段）
- 历史费用全量重算机制（reprice），token 与钱分离

### 采集
- OpenClaw 适配器（三形态文件源含 zst 归档、Anthropic 口径、responseId 去重、清理漏采告警）
- MiniMax Code 适配器实测修正（message.usage.input 系、Anthropic 语义、message_id 去重、自算成本兜底）
- ZCode 适配器就绪（空库检测通过）；thinking 列 + backfill 历史回填
- 采集健康：10 工具状态卡、解析失败/归档清理/同步报告过期告警（last-sync.json）

### 费用口径（多轮用户纠正后定稿）
- 三层账：精确（按量实付）/ 估算（等价参考/占位/自算）/ 订阅固定成本单列
- 订阅 covers + includedCredits：订阅条目可声明覆盖的工具与月含额，
  credit=订阅+赠送配额消耗边际 0（各订阅的具体档位与月费由使用者自行登记，不在文档中固化）
- 10 条官价条目（MiniMax M3/M3.1-Flash、GLM-5.2/5.3-Flash、DeepSeek V4.1-Flash 峰谷、
  Hy4、Kimi K3.1-Pro、qwen4-max 参考、Anthropic 三档），均带来源与核对日期
- credit→CNY 0.048（CodeBuddy 官方加量包面值）；U+FFFD 拒收闸防编码脏数据

### UI（全新设计，不沿用旧版）
- 纸感仪表风零依赖单文件：总览/明细/价格表/模型深度四视图
- 深/浅双主题（持久化+跟随系统）；会话抽屉；费用趋势双模式；订阅感叹号悬浮明细；
  价格编辑器与订阅管理全链路；模型深度（命中率折线/thinking 占比/会话排行）

### 验证与固化
- 验收 8/8 PASS；UI 冒烟 47/47 PASS（Playwright 真实渲染）
- README / ARCHITECTURE / CHANGELOG；package.json v1.0.0 + accept/smoke 脚本；git 首提交

### 裁决不做
- Trae（DB 加密）、豆包/智谱清言（无本地 token 日志）、账户维度（日志无账户字段）、
  代理校验层（日志自洽、工程量大）