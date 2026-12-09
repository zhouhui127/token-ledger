#!/bin/bash
# 打 macOS 分发包：
#   1) dist/token-ledger-mac-v<ver>.zip   —— 解压即用：install.command 双击安装
#   2) dist/TokenLedger-<ver>.pkg        —— 双击用「安装器」装到 /Applications
#
# 用法: bash scripts/make-dist-macos.sh
# 必须在 macOS 上跑（pkgbuild / zip 是 macOS 自带）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VER="$(node -p 'require("./package.json").version')"
DIST="$ROOT/dist"
STAGE="$(mktemp -d)"
PAYLOAD="$(mktemp -d)"
SCRIPTS="$(mktemp -d)"
trap 'rm -rf "$STAGE" "$PAYLOAD" "$SCRIPTS"' EXIT

mkdir -p "$DIST"

# ---------- 1. 挂件（Swift → .app）----------
if command -v swiftc >/dev/null 2>&1; then
  echo "==> 构建 macOS 挂件"
  bash scripts/build-widget-macos.sh "$ROOT/desktop/macos/TokenLedgerWidget.app"
else
  echo "[!] 无 swiftc，跳过挂件构建"
fi

# ---------- 2. zip 包（解压双击 install.command）----------
echo "==> 铺 zip 包内容"
mkdir -p "$STAGE/token-ledger-mac-v$VER"
cp -R "$ROOT/src" "$ROOT/scripts" "$ROOT/package.json" "$ROOT/docs" "$STAGE/token-ledger-mac-v$VER/"
cp "$ROOT/install-macos.sh" "$ROOT/install.command" "$STAGE/token-ledger-mac-v$VER/"
mkdir -p "$STAGE/token-ledger-mac-v$VER/desktop"
if [ -d "$ROOT/desktop/macos/TokenLedgerWidget.app" ]; then
  cp -R "$ROOT/desktop/macos" "$STAGE/token-ledger-mac-v$VER/desktop/"
fi
cp "$ROOT/LICENSE" "$ROOT/README.md" "$ROOT/README-FRIEND.md" "$ROOT/README-FRIEND-MAC.md" \
   "$STAGE/token-ledger-mac-v$VER/" 2>/dev/null || true
rm -rf "$STAGE/token-ledger-mac-v$VER/node_modules"

echo "==> 压 zip"
(cd "$STAGE" && zip -q -r "$DIST/token-ledger-mac-v$VER.zip" "token-ledger-mac-v$VER")
echo "    dist/token-ledger-mac-v$VER.zip"

# ---------- 3. pkg 包（双击「安装器」）----------
if command -v pkgbuild >/dev/null 2>&1; then
  echo "==> 铺 pkg payload"
  bash scripts/install-macos.sh stage "$PAYLOAD"

  echo "==> 写 postinstall"
  cp "$ROOT/scripts/pkg-postinstall.sh" "$SCRIPTS/postinstall"
  chmod +x "$SCRIPTS/postinstall"

  echo "==> pkgbuild"
  pkgbuild \
    --install-location /Applications \
    --root "$PAYLOAD" \
    --scripts "$SCRIPTS" \
    --identifier com.tokenledger.app \
    --version "$VER" \
    "$DIST/TokenLedger-$VER.pkg"
  echo "    dist/TokenLedger-$VER.pkg"

  # 再套一层 .dmg（Mac 用户的直觉：双击 dmg → 里面是 pkg → 走系统「安装器」）
  if command -v productbuild >/dev/null 2>&1; then
    productbuild --package "$DIST/TokenLedger-$VER.pkg" \
      --package-path "$DIST" \
      "$DIST/TokenLedger-$VER.dmg" >/dev/null
    echo "    dist/TokenLedger-$VER.dmg"
  fi
else
  echo "[!] 无 pkgbuild，跳过 pkg 打包"
fi

echo ""
ls -la "$DIST" | grep -Ei "mac|\.pkg" || true
