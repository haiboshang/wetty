#!/usr/bin/env bash
set -euo pipefail

session_name="${1:-main}"
exec tmux new-session -A -s "$session_name"
