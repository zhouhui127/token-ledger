#!/bin/bash
# 确保有一份可用的 Node（≥ 22.15），打印其路径。
#
# 用法: bash scripts/ensure-node.sh [便携版安装目录]
#   便携版默认落在 $HOME/Applications/TokenLedger/node
#
# 顺序：系统 node → 便携版 → 下载便携版（npmmirror 优先，nodejs.org 兜底）
# 不需要 sudo，不改系统 PATH。
set -uo pipefail

NODE_VERSION="v24.18.0"
MIN_MAJOR=22
MIN_MINOR=15
PORTABLE_DIR="${1:-$HOME/Applications/TokenLedger/node}"

_ok() {
  local bin="$1" ver major minor
  [ -n "$bin" ] && [ -x "$bin" ] || return 1
  ver="$("$bin" -e 'process.stdout.write(process.versions.node)' 2>/dev/null)" || return 1
  major="${ver%%.*}"; minor="${ver#*.}"; minor="${minor%%.*}"
  [ "$major" -gt "$MIN_MAJOR" ] && return 0
  [ "$major" -eq "$MIN_MAJOR" ] && [ "$minor" -ge "$MIN_MINOR" ] && return 0
  return 1
}

# 1) 系统 node（含 Homebrew / nvm / fnm 的常见位置）
for cand in \
  "$(command -v node 2>/dev/null || true)" \
  /opt/homebrew/bin/node \
  /usr/local/bin/node \
  "$HOME/.volta/bin/node" \
  "$HOME/.nvm/versions/node/"*/bin/node; do
  [ -n "$cand" ] || continue
  if _ok "$cand"; then
    echo "$cand"
    exit 0
  fi
done

# 2) 已装过的便携版
if _ok "$PORTABLE_DIR/bin/node"; then
  echo "$PORTABLE_DIR/bin/node"
  exit 0
fi

# 3) 下载便携版
arch="$(uname -m)"
case "$arch" in
  arm64|aarch64) file="node-${NODE_VERSION}-darwin-arm64" ;;
  x86_64|amd64) file="node-${NODE_VERSION}-darwin-x64" ;;
  *) echo "" ; exit 1 ;;
esac
tarball="${file}.tar.gz"
tmp="$(mktemp -d)"
for url in \
  "https://npmmirror.com/mirrors/node/${NODE_VERSION}/${tarball}" \
  "https://nodejs.org/dist/${NODE_VERSION}/${tarball}"; do
  echo "[ensure-node] 下载 $url" >&2
  if curl -fL --connect-timeout 20 --retry 2 -o "$tmp/$tarball" "$url" 2>/dev/null; then
    break
  fi
  rm -f "$tmp/$tarball"
done
if [ ! -s "$tmp/$tarball" ]; then
  rm -rf "$tmp"
  echo "[ensure-node] 便携 Node 下载失败，请手动安装 Node ≥ ${MIN_MAJOR}.${MIN_MINOR}" >&2
  exit 1
fi
mkdir -p "$PORTABLE_DIR"
tar -xzf "$tmp/$tarball" -C "$tmp"
if [ -d "$tmp/$file" ]; then
  cp -R "$tmp/$file/." "$PORTABLE_DIR/"
fi
rm -rf "$tmp"
chmod +x "$PORTABLE_DIR/bin/node" 2>/dev/null || true

if _ok "$PORTABLE_DIR/bin/node"; then
  echo "$PORTABLE_DIR/bin/node"
  exit 0
fi
exit 1
