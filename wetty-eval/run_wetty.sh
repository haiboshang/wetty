#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
PID_FILE="$SCRIPT_DIR/.wetty-router.pid"
LOG_FILE="$SCRIPT_DIR/wetty-router.log"
LOCAL_IP=$(hostname -I 2>/dev/null | awk '{print $1}')
URL="https://${WETTY_HOST:-${LOCAL_IP:-localhost}}"

if [[ ! -f /etc/nginx/.htpasswd ]]; then
  printf 'Missing /etc/nginx/.htpasswd; create a Basic Auth user first.\n' >&2
  exit 1
fi
if [[ ! -f "$SCRIPT_DIR/certs/wetty.crt" || ! -f "$SCRIPT_DIR/certs/wetty.key" ]]; then
  printf 'Missing TLS certificate files under %s/certs.\n' "$SCRIPT_DIR" >&2
  exit 1
fi

if [[ -f "$PID_FILE" ]]; then
  pid=$(<"$PID_FILE")
  if kill -0 "$pid" 2>/dev/null; then
    printf 'Wetty router already running (pid %s).\n' "$pid"
  else
    rm -f "$PID_FILE"
  fi
fi

if [[ ! -f "$PID_FILE" ]]; then
  setsid nohup "$SCRIPT_DIR/start-wetty-local.sh" >>"$LOG_FILE" 2>&1 &
  pid=$!
  printf '%s\n' "$pid" >"$PID_FILE"
  for _ in {1..30}; do
    if (echo >/dev/tcp/127.0.0.1/13000) 2>/dev/null; then
      break
    fi
    sleep 0.2
  done
  if ! kill -0 "$pid" 2>/dev/null; then
    printf 'Wetty failed to start; see %s.\n' "$LOG_FILE" >&2
    rm -f "$PID_FILE"
    exit 1
  fi
  printf 'Started Wetty router (pid %s).\n' "$pid"
fi

sudo install -d -m 755 /etc/nginx/certs
sudo install -m 644 "$SCRIPT_DIR/certs/wetty.crt" /etc/nginx/certs/wetty.crt
sudo install -m 600 "$SCRIPT_DIR/certs/wetty.key" /etc/nginx/certs/wetty.key
sudo install -m 644 "$SCRIPT_DIR/nginx/wetty.conf" /etc/nginx/sites-available/wetty
sudo ln -sfn /etc/nginx/sites-available/wetty /etc/nginx/sites-enabled/wetty
sudo nginx -t
if systemctl is-active --quiet nginx; then
  sudo systemctl reload nginx
else
  sudo systemctl enable --now nginx
fi

printf 'Opening %s\n' "$URL"
if command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$URL" >/dev/null 2>&1 &
elif command -v gio >/dev/null 2>&1; then
  gio open "$URL" >/dev/null 2>&1 &
else
  printf 'Open this URL in a browser: %s\n' "$URL"
fi
