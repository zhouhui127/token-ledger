# Token Ledger · 朋友安装指南

本机 AI 工具 token 消耗看板：统计你电脑上 Claude Code / WorkBuddy / OpenClaw / MiniMax Code /
ZCode 等工具的每日 token 用量，并按价格表估算费用。**所有数据只留在你自己的电脑，不上传任何地方。**

## 安装（Windows 10/11）

1. 解压 zip 到任意目录（如 `下载\token-ledger`）
2. 双击 **install.cmd**
   - 已装 Node ≥ 22：直接用
   - 没装：自动从 npmmirror 下载便携 Node（约 30MB，只放在安装目录，不污染系统）
3. 完成后自动打开应用窗口；桌面 / 开始菜单出现 **Token Ledger** 图标，以后双击它即可

安装位置：`%LOCALAPPDATA%\TokenLedger`（应用 + 便携 Node）；
数据位置：`%USERPROFILE%\.token-dashboard`（用量库 / 你的价格与订阅设置）。

### 若提示"禁止运行脚本"

PowerShell 执行策略拦截时，**你自己**打开 PowerShell 执行一次（仅当前用户、允许本地脚本）：

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

然后重新双击 install.cmd。这是你的机器你的选择；不放心可装完再改回 `Restricted`。

## 你会看到什么

- **总览**：今日/本月 token 四分（新输入/输出/缓存读/缓存写）、费用三层（精确/估算/订阅固定）、
  每日趋势、各工具采集状态
- **明细 / 价格表 / 模型深度**：事件级查询、价格与订阅管理、缓存命中率与 thinking 占比
- 没装的工具会显示"未安装/未检测到"，不影响其他工具统计

## 费用口径（重要）

- 内置价格表是**公开官价**，仅供估算；你的实际协议价/套餐请在「价格表」页自行覆盖
- 订阅制工具（如各类 Coding Plan / Token Plan）：在「价格表 → 订阅固定成本」添加你的月费，
  订阅内用量按官价折"等价参考"入估算层，不与月费重复计钱
- 汇率为手动固定值，可在价格页修改

## 卸载

运行 `%LOCALAPPDATA%\TokenLedger\app\scripts\uninstall.ps1`（停自启 + 删快捷方式），
然后手动删除安装目录；数据目录如不再需要一并删除。

## 常见问题

- **桌面图标旧/糊**：Explorer 图标缓存按路径键控；本包图标文件名带版本号已绕过；
  仍异常时注销重登一次
- **任务栏图标**：取应用 favicon（多尺寸），重开窗口即刷新
- **端口**：默认 7789，仅监听 127.0.0.1；被占用时 `node src/index.mjs web --port 7790`
- **更新**：朋友处无自动更新；拿新版 zip 重跑 install.cmd 即覆盖升级（数据不受影响）
- **macOS / Linux**：暂不支持（安装器与快捷方式为 Windows 专用）