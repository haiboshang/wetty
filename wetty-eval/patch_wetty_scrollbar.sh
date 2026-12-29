#!/usr/bin/env bash
# Wetty's distributed stylesheet hides xterm.js' native viewport scrollbar.
# Reapply this small patch after npm installs/updates, before the router starts.

set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
CSS_FILE="$SCRIPT_DIR/node_modules/wetty/build/client/wetty.css"
HIDDEN_RULE='.xterm .xterm-viewport{overflow-y:hidden}'
VISIBLE_RULE='.xterm .xterm-viewport{overflow-y:scroll}'

if [[ ! -f "$CSS_FILE" ]]; then
  printf 'Wetty scrollbar patch skipped: missing %s\n' "$CSS_FILE" >&2
  exit 1
fi

if grep -Fq "$VISIBLE_RULE" "$CSS_FILE"; then
  printf 'Wetty scrollbar CSS is already enabled.\n'
elif grep -Fq "$HIDDEN_RULE" "$CSS_FILE"; then
  sed -i "s|$HIDDEN_RULE|$VISIBLE_RULE|" "$CSS_FILE"
  printf 'Enabled Wetty terminal scrollbar.\n'
else
  printf 'Wetty scrollbar patch failed: expected CSS rule was not found.\n' >&2
  exit 1
fi
