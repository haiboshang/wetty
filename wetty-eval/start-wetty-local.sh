#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
"$SCRIPT_DIR/patch_wetty_scrollbar.sh"
cd "$SCRIPT_DIR"
exec node "$SCRIPT_DIR/session-router.js"
