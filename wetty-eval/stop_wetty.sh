#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
PID_FILE="$SCRIPT_DIR/.wetty-router.pid"

pid=''
if [[ -f "$PID_FILE" ]]; then
  pid=$(<"$PID_FILE")
fi
child_pids=()
while read -r child_pid; do
  [[ -n "$pid" && "$child_pid" == "$pid" ]] || child_pids+=("$child_pid")
done < <(ps -eo pid=,args= | awk -v dir="$SCRIPT_DIR" 'index($0, dir) && (index($0, "node_modules/.bin/wetty") || index($0, "npm exec wetty") || index($0, "sh -c") && index($0, "wetty")) { print $1 }')

for child_pid in "${child_pids[@]}"; do
  kill "$child_pid" 2>/dev/null || true
done
if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
  kill -- "-$pid" 2>/dev/null || kill "$pid"
  for _ in {1..25}; do
    if ! kill -0 "$pid" 2>/dev/null; then
      break
    fi
    sleep 0.2
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  fi
  printf 'Stopped Wetty router (pid %s).\n' "$pid"
elif [[ -n "$pid" ]]; then
  printf 'Wetty router process %s was not running.\n' "$pid"
fi
for child_pid in "${child_pids[@]}"; do
  if kill -0 "$child_pid" 2>/dev/null; then
    kill -KILL "$child_pid" 2>/dev/null || true
  fi
done
rm -f "$PID_FILE"
if [[ ${#child_pids[@]} -gt 0 ]]; then
  printf 'Stopped %s Wetty child process(es).\n' "${#child_pids[@]}"
elif [[ -z "$pid" ]]; then
  printf 'No Wetty processes were found.\n'
fi
printf 'Nginx was left running because it may serve other sites.\n'
