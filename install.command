#!/bin/bash
# Token Ledger · macOS 双击安装入口
# 双击本文件（.command）即可安装；也可以在终端里跑 bash install.command
cd "$(dirname "$0")"
chmod +x install-macos.sh scripts/install-macos.sh 2>/dev/null || true
exec bash install-macos.sh "$@"
