#!/bin/bash
# Token Ledger · macOS 一键安装入口（zip 解压后双击 install.command，或在终端跑本脚本）
# 真正的逻辑在 scripts/install-macos.sh
set -euo pipefail
cd "$(dirname "$0")"
exec bash scripts/install-macos.sh install "$@"
