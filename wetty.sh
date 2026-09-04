#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

usage() {
  printf 'Usage: %s {start|stop|restart}\n' "$(basename "$0")" >&2
}

case "${1:-}" in
  start)
    exec "$SCRIPT_DIR/start_wetty.sh"
    ;;
  stop)
    exec "$SCRIPT_DIR/stop_wetty.sh"
    ;;
  restart)
    "$SCRIPT_DIR/stop_wetty.sh"
    exec "$SCRIPT_DIR/start_wetty.sh"
    ;;
  *)
    usage
    exit 2
    ;;
esac
