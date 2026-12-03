# 贡献指南

感谢关注 Token Ledger。这个项目定位是**本机优先**的个人工具：数据 100% 留在本机，
无账号、无遥测、无云端上传。改动请保持这个前提。

## 开发环境

- **Node ≥ 22.5**（用到内置的 `node:sqlite` 与 `node:zlib` zstd）
- **主程序零第三方运行时依赖** —— 不要在 `src/` 里引入 npm 包
- Windows 为主（桌面挂件是 C# WinForms），其他平台的 Web 部分理论上可跑

```bash
git clone https://github.com/zhouhui127/token-ledger.git
cd token-ledger
npm install            # 无依赖，此步仅校验环境
node src/index.mjs web --open
```

## 目录结构

| 路径 | 作用 |
|---|---|
| `src/adapters/` | 各 AI 工具的日志采集适配器（Claude Code / WorkBuddy / OpenClaw / …） |
| `src/core/` | SQLite 库、定价引擎、缓存、路径归类、zip 备份等 |
| `src/server.mjs` | HTTP 服务与全部 API 路由 |
| `src/web/` | 单页看板（原生 JS，无前端框架） |
| `src/widget/TokenLedgerWidget.cs` | 原生 WinForms 桌面挂件 |
| `scripts/` | 安装器、dist 打包、Playwright 冒烟、图标生成 |

## 加一个新适配器

1. 在 `src/adapters/` 新建 `<tool>.mjs`，导出 `detect()` / `detectLite()` / `parse*()` / `buildEvent()`
2. `detectLite()` 要**早退**（找到第一个匹配文件就停）—— 全量遍历曾经是总览慢 1.3s 的主因
3. 在 `src/adapters/index.mjs` 注册
4. `buildEvent()` 必须给出**稳定且唯一的 `dedupe_key`**（入库靠它幂等去重）
5. 价格：新增模型要进 `src/core/prices.default.json`，否则会计入"未计价清单"

## 提交前自检

```bash
npm run accept    # 适配器 + 价格体系验收（11 项）
npm run smoke     # Playwright UI 冒烟（84 项，需 chromium）
npm run dist      # 重新打包 zip
```

冒烟需要 Playwright（**不是**运行时依赖，单独装）：

```bash
npm i -D playwright && npx playwright install chromium
npm run smoke
```

没装 Playwright 时冒烟会给出明确提示并退出（exit 2），不会静默通过。

## 约定

- **不要**在代码或文档里写真实用户名 / 本机绝对路径 / 账号 / 密钥 —— 公开仓库里这些是隐私
  （页脚数据库路径已刻意脱敏成 `~/usage.db`；新增输出路径的地方请照做）
- 数据库 schema 变更走 `src/core/db.mjs` 的 `migrate()`，用 `CREATE INDEX/TABLE IF NOT EXISTS`
- 缓存（`src/core/cache.mjs`）的 TTL 必须大于前端 60s 自动刷新周期，否则等于没缓存
- 改完接口记得同步 `src/web/index.html` 的调用与 README 的接口说明

## 提交信息

沿用仓库现有风格：中文一句话概括 + 必要时的实测数据，例如

```
v1.17.0: 明细页加 provider 筛选 -- 338ms -> 8ms
```
