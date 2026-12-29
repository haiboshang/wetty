#!/usr/bin/env bash
# Export Codex session history recorded in z7015-* workspaces to SpreadsheetML.
# Usage: ./export_sessions_xls.sh [output.xls]

set -euo pipefail

output_path="${1:-sessions.xls}"
if [[ $# -gt 1 ]]; then
  printf 'Usage: %s [output.xls]\n' "$0" >&2
  exit 2
fi

xml_escape() {
  local value=$1
  value=${value//&/\&amp;}
  value=${value//</\&lt;}
  value=${value//>/\&gt;}
  value=${value//\"/\&quot;}
  value=${value//\'/\&apos;}
  printf '%s' "$value"
}

records_file=$(mktemp)
trap 'rm -f "$records_file"' EXIT

shopt -s nullglob
for project_dir in /home/hashang/z7015-*; do
  workspace="$project_dir/embedded-firmware"
  [[ -d "$workspace" ]] || continue

  # Support the usual name plus the historical singular and misspelled variants.
  for history_file in "$workspace/sessions.md" "$workspace/sessons.md" "$workspace/session.md"; do
    [[ -f "$history_file" ]] || continue

    awk -v workspace="$workspace" '
      function trim(s) { sub(/^[[:space:]]+/, "", s); sub(/[[:space:]]+$/, "", s); return s }
      function emit(id, summary) {
        id = trim(id); summary = trim(summary)
        gsub(/^`|`$/, "", id)
        if (id != "" && summary != "") print id "\t" summary "\t" workspace
      }
      {
        line = $0
        sub(/\r$/, "", line)
        if (line ~ /^[[:space:]]*$/ || line ~ /^[[:space:]]*#/) next

        # Markdown table: | session id | summary | ... |
        if (line ~ /^[[:space:]]*\|/) {
          count = split(line, cells, "|")
          id = trim(cells[2]); summary = trim(cells[3])
          if (id ~ /^-+$/ || tolower(id) ~ /session[[:space:]_-]*id/) next
          emit(id, summary)
          next
        }

        # Markdown list: - `id` — summary (also accepts normal/fullwidth colons).
        if (line ~ /^[[:space:]]*[-*][[:space:]]+/) {
          sub(/^[[:space:]]*[-*][[:space:]]+/, "", line)
          if (match(line, /^`[^`]+`/)) {
            # Extract the first backtick-delimited token without relying on GNU awk.
            rest = line
            sub(/^`/, "", rest); split(rest, pieces, "`")
            id = pieces[1]
            summary = rest
            sub(/^[^`]*`[[:space:]]*/, "", summary)
            fullwidth_colon = sprintf("%c%c%c", 239, 188, 154)
            if (index(summary, fullwidth_colon) == 1) {
              summary = substr(summary, 4)
            } else {
              sub(/^[—–:-][[:space:]]*/, "", summary)
            }
            emit(id, summary)
          }
          next
        }

        # Plain format with a colon separator: session-id：summary.
        fullwidth_colon = sprintf("%c%c%c", 239, 188, 154)
        colon = index(line, fullwidth_colon)
        separator_bytes = 3
        if (colon == 0) {
          colon = index(line, ":")
          separator_bytes = 1
        }
        if (colon > 1) {
          id = substr(line, 1, colon - 1)
          summary = substr(line, colon + separator_bytes)
          if (id !~ /[[:space:]]/ && tolower(id) != "session") {
            emit(id, summary)
            next
          }
        }

        # Plain format: session-id followed by whitespace and a summary.
        if (match(line, /^[^[:space:]]+[[:space:]]+/)) {
          id = line
          sub(/[[:space:]].*$/, "", id)
          summary = line
          sub(/^[^[:space:]]+[[:space:]]+/, "", summary)
          if (tolower(id) != "session" && tolower(id) != "session_id") emit(id, summary)
        }
      }
    ' "$history_file" >> "$records_file"
  done
done

{
  printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>'
  printf '%s\n' '<?mso-application progid="Excel.Sheet"?>'
  printf '%s\n' '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">'
  printf '%s\n' '  <Worksheet ss:Name="sessions"><Table>'
  printf '%s\n' '    <Row><Cell><Data ss:Type="String">session id</Data></Cell><Cell><Data ss:Type="String">summary</Data></Cell><Cell><Data ss:Type="String">workspace</Data></Cell></Row>'
  while IFS=$'\t' read -r session_id summary workspace; do
    printf '    <Row><Cell><Data ss:Type="String">%s</Data></Cell><Cell><Data ss:Type="String">%s</Data></Cell><Cell><Data ss:Type="String">%s</Data></Cell></Row>\n' \
      "$(xml_escape "$session_id")" "$(xml_escape "$summary")" "$(xml_escape "$workspace")"
  done < "$records_file"
  printf '%s\n' '  </Table></Worksheet>'
  printf '%s\n' '</Workbook>'
} > "$output_path"

record_count=$(wc -l < "$records_file")
printf 'Exported %s session record(s) to %s\n' "$record_count" "$output_path"
