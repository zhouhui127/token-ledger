#!/bin/bash
# Token Ledger · macOS 卸载
# 用法：bash scripts/uninstall-macos.sh
set -euo pipefail
cd "$(dirname "$0")/.."
exec bash scripts/install-macos.sh uninstall "$@"
