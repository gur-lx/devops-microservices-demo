#!/usr/bin/env bash
# Runs backup.sh and reports the result.
#   - on failure always, on success only if BACKUP_NOTIFY_SUCCESS=1
#   - to Google Chat if GOOGLE_CHAT_WEBHOOK_URL is set
#   - to AWS SNS if SNS_TOPIC_ARN is set
# Messages contain host, backup name, size, exit code and the last log lines;
# no secrets. A failing notification never changes the exit code: the script
# exits with the backup's exit code.
#
# Settings are read from /etc/default/app-backup if it exists (BACKUP_ENV_FILE
# overrides the path), plus the same variables as backup.sh.
set -uo pipefail

ENV_FILE="${BACKUP_ENV_FILE:-/etc/default/app-backup}"
if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck source=/dev/null
  . "$ENV_FILE"
  set +a
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKUP_SCRIPT="${BACKUP_SCRIPT:-$SCRIPT_DIR/backup.sh}"
HOST="$(hostname -s)"
OUT="$(mktemp)"
trap 'rm -f "$OUT"' EXIT

START="$(date +%s)"
"$BACKUP_SCRIPT" "$@" >"$OUT" 2>&1
RC=$?
DURATION=$(( $(date +%s) - START ))
cat "$OUT"

if [ "$RC" -eq 0 ]; then STATUS="SUCCESS"; else STATUS="FAILED"; fi
if [ "$RC" -eq 0 ] && [ "${BACKUP_NOTIFY_SUCCESS:-0}" != 1 ]; then exit 0; fi

FILE="$(sed -n 's/^BACKUP_FILE=//p' "$OUT" | tail -n1)"
if [ -n "$FILE" ] && [ -f "$FILE" ]; then
  NAME="$(basename "$FILE")"
  SIZE="$(du -h "$FILE" | cut -f1)"
else
  NAME="(none created)"; SIZE="-"
fi
if [ -n "${S3_BUCKET:-}" ]; then DEST="s3://${S3_BUCKET}/${S3_PREFIX:-backups}/"; else DEST="local only"; fi
ERRORS=""
[ "$RC" -ne 0 ] && ERRORS="
Error (last log lines):
$(tail -n 8 "$OUT")"

MESSAGE="Backup ${STATUS} on ${HOST}
Time:      $(date -u '+%Y-%m-%d %H:%M:%S UTC')
Backup:    ${NAME}
Size:      ${SIZE}
Stored:    ${DEST}
Duration:  ${DURATION}s
Exit code: ${RC}${ERRORS}"

if [ -n "${GOOGLE_CHAT_WEBHOOK_URL:-}" ]; then
  if command -v python3 >/dev/null 2>&1; then
    PAYLOAD="$(printf '%s' "$MESSAGE" | python3 -c 'import json,sys; print(json.dumps({"text": sys.stdin.read()}))')"
  else
    esc="${MESSAGE//\\/\\\\}"; esc="${esc//\"/\\\"}"; esc="${esc//$'\n'/\\n}"
    PAYLOAD="{\"text\": \"$esc\"}"
  fi
  curl -sS --max-time 15 --connect-timeout 5 -X POST -H 'Content-Type: application/json; charset=UTF-8' \
    -d "$PAYLOAD" "$GOOGLE_CHAT_WEBHOOK_URL" >/dev/null \
    || echo "[$(date -u +%FT%TZ)] WARN: could not send Google Chat alert" >&2
fi

if [ -n "${SNS_TOPIC_ARN:-}" ]; then
  REGION="$(echo "$SNS_TOPIC_ARN" | cut -d: -f4)"
  if command -v aws >/dev/null 2>&1; then
    timeout 30 aws sns publish --region "$REGION" --topic-arn "$SNS_TOPIC_ARN" \
      --subject "[backup] ${STATUS} on ${HOST}" --message "$MESSAGE" >/dev/null \
      || echo "[$(date -u +%FT%TZ)] WARN: could not send SNS alert" >&2
  else
    echo "[$(date -u +%FT%TZ)] WARN: aws CLI missing, SNS alert not sent" >&2
  fi
fi

exit "$RC"
