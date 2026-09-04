#!/usr/bin/env bash
set -euo pipefail

cd /home/hashang/myagent/wetty-eval
exec node /home/hashang/myagent/wetty-eval/session-router.js
