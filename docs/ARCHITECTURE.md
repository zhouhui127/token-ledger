# Token Ledger 架构说明（v1.0.0）

## 数据流

```
工具日志/SQLite ──adapters/*.mjs──▶ buildEvent(base.mjs 归一化)
                                        │  口径换算 + 模型归一 + 初步计价
                                        ▼
                              insertEvents(db.mjs, INSERT OR IGNORE)
                                        │  dedupe_key 主键幂等
                                        ▼
                              usage_event (SQLite WAL)
                                        │  sync 入库后 / reprice 命令 / 价格保存后
                                        ▼
                              repriceAll(reprice.mjs) 全量重算费用列
                                        │
                                        ▼
                              server.mjs 聚合 API ──▶ web/index.html（零依赖单文件 UI）
```

守护进程（`index.mjs daemon`）每 15 分钟跑 `runSync`；`runSync` 结束写 `last-sync.json`
（供 UI 做解析失败/归档清理/报告过期告警），有新增时自动 `repriceAll`。

## 存储（~/.token-dashboard/，与代码分离）

| 文件 | 内容 |
|---|---|
| usage.db | usage_event / meta / import_batch；WAL；busy_timeout 5s |
| cursor.json | 每文件字节偏移游标（文件截断自动重置重读，靠 dedupe 防重） |
| settings.json | fxUsdToCny / fxDate / creditToCny / subscriptions[] |
| prices.user.json | 用户价格覆盖（同 id 覆盖内置） |
| daemon.log / daemon.pid / daemon.vbs | 守护日志与自启 |
| last-sync.json | 最近一次同步报告（告警数据源） |

### usage_event 关键列

- 四分：`input_fresh / output / cache_read / cache_write`（归一后 input_fresh 不含缓存）+ `total_tokens`
- `thinking`（v4）：CC `output_tokens_details.thinking_tokens`，`backfill` 命令可历史回填
- 费用：`cost_usd / cost_cny` **原币双列恰好一列有值**（按价格条目币种），`cost_estimated`（0 精确 / 1 估算）
- 溯源：`price_id / price_confidence`（contract / official / placeholder / reference / covered / credit）
- 归因：`session_id / project_path / source / batch_id`；`credit`（WB 配额计数）
- 幂等：`dedupe_key` 主键

## 各适配器口径（实测闭环）

| 适配器 | 源 | input 语义 | 去重键 | 备注 |
|---|---|---|---|---|
| claude-code | projects/**/*.jsonl | Anthropic：input 不含缓存 | sessionId+message.id | 一条响应按 content block 写多行带同份 usage，必须按 message.id 去重 |
| workbuddy | projects/**/*.jsonl | OpenAI：input **含** cache_read，须减 | rec.id/callId | 双形态 usage 只认 message.usage；cache_creation 实测恒 0 |
| openclaw | sessions/ 三形态 | Anthropic | sessionId+responseId | zst 用 node:zlib 解压；trajectory 无 usage 不读；归档清理计 stats.missing |
| minimax-code | v2/sessions/**/messages.jsonl | Anthropic（schema 标志 inputIncludesCache=false） | message_id | schema 候选探测命中锁定 meta；ts 在 message.timestamp |
| zcode | cli/db/db.sqlite | 表列直读 | 行 id | 水位线增量；只读副本打开 |
| kimi-code / codex-cli | 各自会话日志 | 各异 | 各异 | 范围外保留 |

## 计价管线（reprice.mjs / base.mjs 同逻辑）

1. `credit != null`：
   - 被订阅覆盖（含 ¥0 免费档，按事件月匹配 covers+from/to）→ 有官价条目则 token 等价参考入估算层
     （confidence=reference）；无官价 → confidence=credit（配额内零成本）
   - 未覆盖 → creditToCny 系数折 CNY 入精确层（confidence=credit）
2. 非 credit：价格表按 (model, 事件日) 匹配版本 → 峰谷按事件本地小时 → 原币金额；
   - 被订阅覆盖 → 降级估算层 reference（实付在订阅月费层）
   - 无条目但有工具自算成本（openclaw/minimax `usage.cost.total`>0）→ 保留 self-cost（official）
   - 无条目但被订阅覆盖 → confidence=covered（订阅已覆盖，不计入未计价）
   - 否则 unpriced（待确认）
3. cacheWrite 单价缺失按 input 价保守估算并降级 estimated=1

未计价统计（costSplitRows/unpricedModels/distinctModels）排除 confidence=covered 与 credit 非空行。

## 订阅模型（settings.subscriptions[]）

`{ id, name, monthlyCny(>=0), from, to, covers[], includedCredits, note }`
- 月费按 from/to 月份区间计入对应月总览（历史保留，停续费=设 to 而非删除）
- covers 决定配额/参考语义；includedCredits 仅作展示与备注（赠送积分叠加，边际恒 0）
- 真实付费加量包=一次性购买，发生时单独记账（当前未实现录入入口，备注约定）

## API（server.mjs，127.0.0.1 only）

`/api/summary?month` `/api/model?model&month` `/api/events[.csv]` `/api/session?id`
`/api/export.csv?month` `/api/prices GET/POST`（POST 触发 reprice；含 U+FFFD 拒收闸防 GBK 脏数据）
`/api/reprice` `/api/sync` `/api/status` `/api/health` `/api/import[s]` `/api/import/undo`

## 测试基建

- `scripts/accept.mjs`（npm run accept）：8 项——各适配器真实数据幂等/非负/去重 + 价格体系
  （协议算例/缓存算例/日期版本化/峰谷算例/未知不估价/库内一致性/credit 优先）
- `scripts/smoke-ui.mjs`（npm run smoke）：47 项 Playwright 真实渲染——四视图、双主题持久化、
  价格编辑器与订阅管理全链路（补价→重算→删除恢复）、抽屉、导出入口、控制台零错误
- 断言原则：活数据漂移容忍（只针对目标模型/置信度迁移断言）；条件等待不用固定 sleep；
  select option 用 state:'attached'

## 运维坑（必读）

1. **改代码后必须停旧 web 进程再启**（否则 EADDRINUSE 新进程退出、请求打到旧代码）
2. **带中文的 API 写入走 UTF-8 文件体**（`curl --data-binary @file`）；shell 直传中文会被转 GBK
   产生 U+FFFD 脏数据（服务端已有拒收闸）
3. bash 双引号内嵌 python 脚本勿含反引号（SQL 模板串会被命令替换吃掉）
4. OpenClaw 归档清理周期 vs 同步频率：漏采风险由 last-sync.json missing 计数告警