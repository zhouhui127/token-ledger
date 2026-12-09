#!/bin/bash
# 编译 macOS 菜单栏挂件：Swift → .app bundle
#
# 用法: bash scripts/build-widget-macos.sh [输出目录]
# 默认输出 desktop/macos/TokenLedgerWidget.app
#
# 说明：
#   - swiftc 来自 Xcode Command Line Tools（macos runner 上自带；用户机器无需装）
#   - 产物做 **ad-hoc 本地签名**（codesign --sign -），这是未上架 app 的标准做法，
#     可避免双击时提示「应用已损坏」；它不会关闭 Gatekeeper / quarantine
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/src/widget/macos/TokenLedgerWidget.swift"
OUT="${1:-$ROOT/desktop/macos/TokenLedgerWidget.app}"

command -v swiftc >/dev/null 2>&1 || {
  echo "[x] 未找到 swiftc（需 Xcode Command Line Tools：xcode-select --install）" >&2
  exit 1
}

rm -rf "$OUT"
mkdir -p "$OUT/Contents/MacOS" "$OUT/Contents/Resources"

echo "==> 编译 Swift …"
swiftc -O -o "$OUT/Contents/MacOS/TokenLedgerWidget" "$SRC"

cat > "$OUT/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>TokenLedgerWidget</string>
  <key>CFBundleDisplayName</key><string>Token Ledger 挂件</string>
  <key>CFBundleIdentifier</key><string>com.tokenledger.widget</string>
  <key>CFBundleVersion</key><string>1.16.0</string>
  <key>CFBundleShortVersionString</key><string>1.16.0</string>
  <key>CFBundleExecutable</key><string>TokenLedgerWidget</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST

# ad-hoc 本地签名（未上架 app 的标准做法，避免双击提示「应用已损坏」）
if command -v codesign >/dev/null 2>&1; then
  codesign --force --sign - "$OUT" >/dev/null 2>&1 || echo "[!] ad-hoc 签名失败（不影响本机运行）"
fi

echo "==> 挂件已构建：$OUT"
ls -la "$OUT/Contents/MacOS/"
