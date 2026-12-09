# Token Ledger · Mac 安装与使用指南

本机 AI 工具 token 消耗看板：统计你这台 Mac 上 Claude Code / Codex / OpenClaw 等工具的
每日 token 用量，并按价格表估算费用。**所有数据只留在你自己的电脑上，不上传任何地方。**

> Windows 用户请看 [README-FRIEND.md](README-FRIEND.md)。两个版本功能一致，
> 数据目录都是 `~/.token-dashboard`，同一台机器上不会互相干扰。

## 一、安装（macOS 12 及以上）

两种方式，选一个就行。

### 方式 A：装包（推荐，像装普通软件）

1. 到 [Releases](https://github.com/zhouhui127/token-ledger/releases) 下载
   `TokenLedger-<版本>.dmg`（或直接下里面的 `.pkg`）
2. 双击 `.dmg` → 再双击里面的 `TokenLedger-<版本>.pkg` → 按提示点「安装」
3. 装完后，**应用程序** 里就有 **Token Ledger**；桌面也有一个
   `Token Ledger.command`，双击即可打开看板

如果 macOS 提示「无法验证开发者」：**右键点开 → 选「打开」→ 再点「打开」**。
这是未做苹果公证的开源软件的正常流程，只需首次这样操作一次。

### 方式 B：zip 解压版

1. 下载 `token-ledger-mac-v<版本>.zip`，解压
2. 双击解压出来的 **`install.command`**
3. 按提示走完（会问你是否开开机自启，选 Y 即可；不想要就选 n）

## 二、你会看到什么

- **总览**：今日/本月 token 四分（新输入 / 输出 / 缓存读 / 缓存写）、费用三层
  （精确 / 估算 / 订阅固定）、24 小时柱状图、按项目聚合、各工具采集状态
- **明细**：事件级筛选与分页、CSV 导出
- **价格表**：汇率与 credit 系数、订阅固定成本管理、模型补价
- **模型深度 / 模型对比**：缓存命中率、thinking 占比、多模型横向对比
- **菜单栏挂件**（若包里带）：菜单栏右侧显示今日 token，点开看费用与环比

看板会在 Chrome / Edge 里以「无浏览器边框的独立窗口」打开（macOS 的 app 模式）。
没有装 Chrome/Edge 时会退回系统默认浏览器。

## 三、费用口径（重要）

- 内置价格表是**公开官价**，仅供估算；你的实际协议价 / 套餐请在「价格表」页自行覆盖
- 订阅制工具：在「价格表 → 订阅固定成本」添加你的月费；
  订阅内用量按官价折「等价参考」入估算层，不与月费重复计钱
- 汇率为手动固定值，可在价格页修改

## 四、常见问题

- **看板打不开 / 提示找不到 Node**：本应用需要 Node ≥ 22.15。
  安装时若你机器上没有，会自动下载一份便携版放在应用目录里（不改动你的系统）。
  想自己装：`brew install node`
- **端口被占用**：默认 7789，仅监听 127.0.0.1。
  被占用时在终端运行：
  `node "/Applications/TokenLedger.app/Contents/Resources/app/src/index.mjs" web --port 7790`
- **想开开机自启**（登录后后台自动增量同步）：
  `node "/Applications/TokenLedger.app/Contents/Resources/app/src/index.mjs" autostart on`
  取消：`... autostart off`
- **手动同步一次**：
  `node "/Applications/TokenLedger.app/Contents/Resources/app/src/index.mjs" sync`
- **更新**：重新下载新版本覆盖安装即可，数据不受影响
- **哪些工具能用**：取决于你 Mac 上装了哪些 AI 工具。日志里没有 token 的工具
  （如消费级聊天客户端）没法统计，会在「工具状态」里标出来

## 五、卸载

```
node "/Applications/TokenLedger.app/Contents/Resources/app/src/index.mjs" autostart off
rm -rf "/Applications/TokenLedger.app" ~/Applications/TokenLedger ~/Desktop/"Token Ledger.command"
rm -f ~/Library/LaunchAgents/com.tokenledger.daemon.plist
```

数据目录 `~/.token-dashboard` 默认保留，确认不再需要可自行删除。
