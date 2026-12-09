#!/bin/bash
# pkg 安装后的收尾（以 root 身份由 Installer 执行）
#
# 刻意**不做**的事：
#   - 不注册任何登录持久化项（LaunchAgent / 登录项）—— 那属于用户明确同意才该做的事；
#     需要时用户自己执行一行：
#     node "/Applications/TokenLedger.app/Contents/Resources/app/src/index.mjs" autostart on
#   - 不下载任何东西 —— 启动器首次运行时自己解析 Node（系统有就用，没有就下便携版）
set -uo pipefail

APP="/Applications/TokenLedger.app"

if [ ! -d "$APP" ]; then
  echo "[postinstall] 未找到 $APP，跳过"
  exit 0
fi

chmod +x "$APP/Contents/MacOS/TokenLedger" 2>/dev/null || true
chmod +x "$APP/Contents/Resources/app/scripts/"*.sh 2>/dev/null || true

echo "[postinstall] Token Ledger 已安装到 $APP"
echo "[postinstall] 首次启动若 macOS 提示无法验证开发者：右键点开并选打开（仅首次）"
exit 0
