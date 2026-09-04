#!/usr/bin/env bash
set -euo pipefail

AUTH_FILE="/etc/nginx/.htpasswd"

need_root() {
  if [[ ${EUID:-$(id -u)} -ne 0 ]]; then
    printf 'Please run as root, or use: sudo %s\n' "$0 $*" >&2
    exit 1
  fi
}

ensure_auth_file() {
  if [[ ! -f "$AUTH_FILE" ]]; then
    printf 'Auth file not found: %s\n' "$AUTH_FILE" >&2
    printf 'Create first user with: sudo %s adduser <name>\n' "$0" >&2
    exit 1
  fi
}

validate_name() {
  local name="$1"
  if [[ ! "$name" =~ ^[A-Za-z0-9_.-]{1,64}$ ]]; then
    printf 'Invalid username: %s\n' "$name" >&2
    exit 1
  fi
}

list_users() {
  ensure_auth_file
  cut -d: -f1 "$AUTH_FILE"
}

has_user() {
  local name="$1"
  [[ -f "$AUTH_FILE" ]] && grep -q "^${name}:" "$AUTH_FILE"
}

add_user() {
  local name="$1"
  validate_name "$name"
  if [[ -f "$AUTH_FILE" ]]; then
    htpasswd "$AUTH_FILE" "$name"
  else
    htpasswd -c "$AUTH_FILE" "$name"
  fi
}

del_user() {
  local name="$1"
  validate_name "$name"
  ensure_auth_file
  htpasswd -D "$AUTH_FILE" "$name"
}

passwd_user() {
  local name="$1"
  validate_name "$name"
  ensure_auth_file
  htpasswd "$AUTH_FILE" "$name"
}

show_help() {
  cat <<'EOF'
nginx cli commands:
  help                 Show this help
  list                 List http auth users
  users                Same as list
  lsuser               Same as list
  adduser <name>       Add user
  deluser <name>       Delete user
  passwd <name>        Reset password
  exit | quit          Leave interactive mode

Direct usage:
  sudo ./nginx_cli.sh list
  sudo ./nginx_cli.sh users
  sudo ./nginx_cli.sh adduser alice
  sudo ./nginx_cli.sh deluser alice
  sudo ./nginx_cli.sh passwd alice
  sudo ./nginx_cli.sh shell
EOF
}

run_command() {
  local cmd="${1:-}"
  case "$cmd" in
    help|'')
      show_help
      ;;
    list|users|lsuser)
      list_users
      ;;
    adduser)
      shift
      [[ $# -eq 1 ]] || { printf 'Usage: adduser <name>\n' >&2; exit 2; }
      add_user "$1"
      ;;
    deluser)
      shift
      [[ $# -eq 1 ]] || { printf 'Usage: deluser <name>\n' >&2; exit 2; }
      del_user "$1"
      ;;
    passwd)
      shift
      [[ $# -eq 1 ]] || { printf 'Usage: passwd <name>\n' >&2; exit 2; }
      passwd_user "$1"
      ;;
    shell)
      interactive_shell
      ;;
    exit|quit)
      exit 0
      ;;
    *)
      printf 'Unknown command: %s\n' "$cmd" >&2
      exit 2
      ;;
  esac
}

interactive_shell() {
  printf 'Entering nginx cli. Type help for commands.\n'
  while true; do
    printf 'nginx> '
    IFS= read -r line || { printf '\n'; break; }
    [[ -n "$line" ]] || continue
    set -- $line
    case "${1:-}" in
      exit|quit)
        break
        ;;
      *)
        if ! run_command "$@"; then
          printf 'Command failed. Type help for usage.\n' >&2
        fi
        ;;
    esac
  done
}

need_root "$@"
run_command "$@"
