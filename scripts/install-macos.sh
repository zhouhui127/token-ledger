#!/bin/bash
# Token Ledger · macOS 安装脚本（被 install.sh / .pkg postinstall 共同调用）
#
# 子命令：
#   stage <destDir>   把应用文件铺到暂存目录（给 pkgbuild 做 payload 用，不动系统）
#   install           完整安装：~/Applications/TokenLedger.app + 桌面快捷方式 + 询问开机自启
#   uninstall         卸载：停自启 + 删 app（数据目录默认保留）
#
# 设计约束：
#   - macOS 自带 bash 3.2 → 不用 bash4+ 语法（无关联数组、无 ${var^^}）
#   - 不需要 sudo（装到 ~/Applications），不污染系统 PATH
#   - 数据目录沿用 ~/.token-dashboard（与 Windows 版一致，跨平台同一套口径）
#   - 不碰 Gatekeeper / quarantine：不做任何 xattr 操作，也不要求管理员权限。
#     首次打开若被拦（无法验证开发者），用户右键点开一次并选「打开」即可，
#     这是 macOS 对未公证开源软件的正规放行路径。
#   - 开机自启（LaunchAgent）属于登录持久化：必须由用户当场明确同意才注册；
#     非交互环境（pkg 安装 / CI）一律跳过，并告知后续如何自行开启。

set -euo pipefail

ROOT_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

APP_ID="com.tokenledger.app"
LABEL="com.tokenledger.daemon"
APP_NAME="Token Ledger"
NODE_VERSION="v24.18.0"
MIN_NODE_MAJOR=22
MIN_NODE_MINOR=15
INSTALL_DIR="${TOKEN_LEDGER_INSTALL_DIR:-$HOME/Applications/TokenLedger}"
APP_BUNDLE="$HOME/Applications/$APP_NAME.app"

say()  { printf '%s\n' "$*"; }
step() { printf '\033[36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[!]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31m[x]\033[0m %s\n' "$*" >&2; exit 1; }

host_arch() {
  case "$(uname -m)" in
    arm64|aarch64) echo "arm64" ;;
    x86_64|amd64) echo "x64" ;;
    *) echo "$(uname -m)" ;;
  esac
}

resolve_node() {
  # 复用 scripts/ensure-node.sh：系统 node → 便携版 → 下载便携版（npmmirror 优先）
  local found
  found="$(bash "$ROOT_SRC/scripts/ensure-node.sh" "$INSTALL_DIR/node" 2>/dev/null || true)"
  if [ -z "$found" ]; then
    die "未找到可用的 Node（需 22.15 以上）。请用 Homebrew 安装：brew install node"
  fi
  echo "$found"
}

copy_app_files() {
  local src="$1" dest="$2" item
  mkdir -p "$dest"
  for item in src scripts package.json desktop docs; do
    [ -e "$src/$item" ] || continue
    rm -rf "${dest:?}/$item"
    cp -R "$src/$item" "$dest/"
  done
  rm -rf "$dest/node_modules" "$dest/dist" "$dest/.git"
}

write_app_bundle() {
  # "$1" = app 代码目录  "$2" = node 路径  "$3" = .app bundle 目标路径
  # （目标路径必须可传：CI 打 pkg 时 bundle 要落在暂存目录里，不能写死 $HOME/Applications）
  local appdir="$1" nodebin="$2" bundle="$3"
  mkdir -p "$bundle/Contents/MacOS" "$bundle/Contents/Resources"
  rm -rf "$bundle/Contents/Resources/app"
  cp -R "$appdir" "$bundle/Contents/Resources/app"

  cat > "$bundle/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$APP_NAME</string>
  <key>CFBundleDisplayName</key><string>$APP_NAME</string>
  <key>CFBundleIdentifier</key><string>$APP_ID</string>
  <key>CFBundleVersion</key><string>1.16.0</string>
  <key>CFBundleShortVersionString</key><string>1.16.0</string>
  <key>CFBundleExecutable</key><string>TokenLedger</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
</dict>
</plist>
PLIST

  cat > "$bundle/Contents/MacOS/TokenLedger" <<'LAUNCH'
#!/bin/bash
# Token Ledger 启动器（双击 .app 即运行本脚本，起服务并开浏览器 app 窗口）
# 自解析 Node：系统 node → app 内置便携 node（没有就自动下载到 Resources/node）
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$HERE/../Resources/app"
NODE=""
for c in "$HERE/../Resources/node/bin/node" /opt/homebrew/bin/node /usr/local/bin/node "$(command -v node 2>/dev/null)"; do
  [ -n "$c" ] && [ -x "$c" ] || continue
  v="$("$c" -e 'process.stdout.write(process.versions.node)' 2>/dev/null)" || continue
  maj="${v%%.*}"; min="${v#*.}"; min="${min%%.*}"
  if [ "$maj" -gt 22 ] || { [ "$maj" -eq 22 ] && [ "$min" -ge 15 ]; }; then NODE="$c"; break; fi
done
if [ -z "$NODE" ]; then
  NODE="$(bash "$APP/scripts/ensure-node.sh" "$HERE/../Resources/node" 2>/dev/null)" || {
    echo "未找到可用的 Node（需 22.15 以上）。请安装：brew install node"; exit 1; }
fi
exec "$NODE" "$APP/scripts/launch.mjs" "$@"
LAUNCH
  chmod +x "$bundle/Contents/MacOS/TokenLedger"

  if [ -f "$bundle/Contents/Resources/app/desktop/token-ledger.icns" ]; then
    cp "$bundle/Contents/Resources/app/desktop/token-ledger.icns" "$bundle/Contents/Resources/AppIcon.icns"
  fi
}

write_desktop_shortcut() {
  local desk="$HOME/Desktop"
  [ -d "$desk" ] || return 0
  cat > "$desk/$APP_NAME.command" <<CMD
#!/bin/bash
# 双击启动 Token Ledger（后台同步 + 打开看板）
"$APP_BUNDLE/Contents/MacOS/TokenLedger"
CMD
  chmod +x "$desk/$APP_NAME.command"
}

# 开机自启 = 登录持久化 → 必须用户当场明确同意
want_autostart() {
  if [ ! -t 0 ]; then
    say "  （非交互环境，已跳过开机自启注册）"
    say "   之后想开启：node \"$INSTALL_DIR/app/src/index.mjs\" autostart on"
    return 1
  fi
  local ans=""
  printf '  是否注册开机自启（登录后后台增量同步）? [Y/n] ' >&2
  read -r ans || ans=""
  case "$ans" in
    n|N|no|NO) return 1 ;;
    *) return 0 ;;
  esac
}

register_autostart() {
  local nodebin="$1" appdir="$2"
  "$nodebin" "$appdir/src/index.mjs" autostart on || warn "开机自启注册失败（不影响使用，可手动启动）"
}

cmd_stage() {
  local dest="$1"
  [ -n "$dest" ] || die "用法: install-macos.sh stage <destDir>"
  local src nodebin
  src="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  mkdir -p "$dest"
  # 先铺到暂存目录，再搬进 bundle（不能原地搬：write_app_bundle 会先清目标目录）
  copy_app_files "$src" "$dest/app"
  nodebin="$(command -v node 2>/dev/null || echo /usr/bin/node)"
  write_app_bundle "$dest/app" "$nodebin" "$dest/TokenLedger.app"
  rm -rf "$dest/app"
  say "已铺好 payload：$dest/TokenLedger.app"
}

cmd_install() {
  local src nodebin
  src="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  [ "$(uname -s)" = "Darwin" ] || die "此脚本用于 macOS；Windows 请用 install.cmd"

  step "准备目录：$INSTALL_DIR"
  mkdir -p "$INSTALL_DIR"

  step "复制应用文件"
  copy_app_files "$src" "$INSTALL_DIR/app"

  step "准备 Node 运行时"
  nodebin="$(resolve_node)"
  say "    Node：$nodebin"

  step "生成 .app 启动器"
  write_app_bundle "$INSTALL_DIR/app" "$nodebin" "$APP_BUNDLE"
  say "    $APP_BUNDLE"

  step "创建桌面快捷方式"
  write_desktop_shortcut

  step "开机自启（登录后后台增量同步）"
  if want_autostart; then
    register_autostart "$nodebin" "$INSTALL_DIR/app"
  fi

  step "启动"
  "$nodebin" "$INSTALL_DIR/app/scripts/launch.mjs" || warn "自动开窗失败，手动双击桌面上的「$APP_NAME.command」"

  say ""
  say "安装完成。"
  say "  应用：$APP_BUNDLE"
  say "  桌面：$HOME/Desktop/$APP_NAME.command（双击即可打开）"
  say "  数据：$HOME/.token-dashboard（仅本机，不上传）"
  say ""
  say "  首次打开若 macOS 提示「无法验证开发者」：右键点开并选「打开」。仅首次。"
}

cmd_uninstall() {
  step "停止并移除开机自启"
  if [ -f "$INSTALL_DIR/app/src/index.mjs" ]; then
    local nodebin
    nodebin="$(command -v node 2>/dev/null || echo /usr/bin/node)"
    "$nodebin" "$INSTALL_DIR/app/src/index.mjs" autostart off 2>/dev/null || true
  fi
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"

  step "删除应用与桌面快捷方式"
  rm -rf "$APP_BUNDLE"
  rm -f "$HOME/Desktop/$APP_NAME.command"
  rm -rf "$INSTALL_DIR"
  say "已卸载。数据目录仍保留（如不再需要可手动删除）：$HOME/.token-dashboard"
}

case "${1:-install}" in
  stage)     shift; cmd_stage "$@" ;;
  install)   cmd_install ;;
  uninstall) cmd_uninstall ;;
  *) die "未知子命令：$1（可用：stage / install / uninstall）" ;;
esac
