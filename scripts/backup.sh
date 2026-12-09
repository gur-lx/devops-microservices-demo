#!/usr/bin/env bash
# Backup of the shared PostgreSQL database (appdb) and the service logs.
#
# Creates  $BACKUP_DIR/app-backup-<host>-<UTC stamp>.tar  containing:
#   appdb.dump       pg_dump --format=custom, taken from the running container
#                    (consistent snapshot, no downtime). The raw data/postgres
#                    folder is never copied: a live data directory may not restore.
#   logs.tar.gz      the $DEPLOY_PATH/logs folder
#   manifest.txt     date, host, image tag, size and sha256 of each file
# If S3_BUCKET is set the tar is uploaded with server-side encryption (AES256)
# and verified; otherwise the backup stays local. Local copies older than
# KEEP_DAYS are deleted.
#
# Usage: backup.sh [--dry-run] [-h|--help]
#
# Environment (all optional):
#   DEPLOY_PATH   /var/www/html/microservices-devops.app/devops-microservices-demo
#   COMPOSE_FILE  $DEPLOY_PATH/docker-compose.yml
#   BACKUP_DIR    $DEPLOY_PATH/backups
#   S3_BUCKET     bucket name (no s3://). Empty = local-only
#   S3_PREFIX     backups
#   KEEP_DAYS     3   (local retention)
#
# The last line printed on success is "BACKUP_FILE=<path>" (used by
# backup-with-alert.sh). No secrets are read or printed: pg_dump runs inside
# the container over the local socket.
set -euo pipefail

DEPLOY_PATH="${DEPLOY_PATH:-/var/www/html/microservices-devops.app/devops-microservices-demo}"
COMPOSE_FILE="${COMPOSE_FILE:-$DEPLOY_PATH/docker-compose.yml}"
BACKUP_DIR="${BACKUP_DIR:-$DEPLOY_PATH/backups}"
S3_BUCKET="${S3_BUCKET:-}"
S3_PREFIX="${S3_PREFIX:-backups}"
KEEP_DAYS="${KEEP_DAYS:-3}"
LOGS_DIR="${LOGS_DIR:-$DEPLOY_PATH/logs}"
DRY_RUN=0

log() { echo "[$(date -u +%FT%TZ)] $*"; }
die() { log "ERROR: $*" >&2; exit 1; }

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $arg" ;;
  esac
done

case "$KEEP_DAYS" in ''|*[!0-9]*) die "KEEP_DAYS must be a number, got '$KEEP_DAYS'" ;; esac

HOST="$(hostname -s)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
NAME="app-backup-${HOST}-${STAMP}"
ARCHIVE="$BACKUP_DIR/$NAME.tar"
S3_URI="s3://${S3_BUCKET}/${S3_PREFIX}/${HOST}/${NAME}.tar"

if [ "$DRY_RUN" = 1 ]; then
  log "DRY RUN: nothing will be written"
  log "would run:   docker compose -f $COMPOSE_FILE exec -T postgres pg_dump -U app -d appdb --format=custom"
  log "would tar:   $LOGS_DIR -> logs.tar.gz"
  log "would write: manifest.txt (sizes, sha256, image tag from $(dirname "$COMPOSE_FILE")/.env)"
  log "would create: $ARCHIVE"
  if [ -n "$S3_BUCKET" ]; then
    log "would upload: $S3_URI (--sse AES256) and verify it"
  else
    log "S3_BUCKET is empty: local-only mode, no upload"
  fi
  log "would delete local app-backup-*.tar in $BACKUP_DIR older than $KEEP_DAYS days"
  exit 0
fi

command -v docker >/dev/null 2>&1 || die "docker is not installed"
[ -f "$COMPOSE_FILE" ] || die "compose file not found: $COMPOSE_FILE"
if [ -n "$S3_BUCKET" ]; then
  command -v aws >/dev/null 2>&1 || die "S3_BUCKET is set but the aws CLI is not installed"
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
exec 9>"$BACKUP_DIR/.backup.lock"
flock -n 9 || die "another backup is already running"

WORK="$(mktemp -d "$BACKUP_DIR/.work-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
STAGE="$WORK/$NAME"
mkdir -p "$STAGE"

# 1. Database: consistent logical dump from the running container.
log "dumping appdb"
docker compose -f "$COMPOSE_FILE" exec -T postgres \
  pg_dump -U app -d appdb --format=custom > "$STAGE/appdb.dump" \
  || die "pg_dump failed (is the postgres service running?)"
[ -s "$STAGE/appdb.dump" ] || die "pg_dump produced an empty file"

# 2. Logs
if [ -d "$LOGS_DIR" ]; then
  log "archiving logs from $LOGS_DIR"
  tar -C "$(dirname "$LOGS_DIR")" -czf "$STAGE/logs.tar.gz" "$(basename "$LOGS_DIR")" \
    || die "could not archive $LOGS_DIR"
else
  log "WARN: $LOGS_DIR does not exist, archiving an empty logs folder"
  mkdir -p "$WORK/empty/logs"
  tar -C "$WORK/empty" -czf "$STAGE/logs.tar.gz" logs
fi

# 3. Manifest
IMAGE_TAG="unknown"
ENV_FILE="$(dirname "$COMPOSE_FILE")/.env"
if [ -f "$ENV_FILE" ]; then
  tag="$(grep -m1 '^IMAGE_TAG=' "$ENV_FILE" | cut -d= -f2- || true)"
  [ -n "$tag" ] && IMAGE_TAG="$tag"
fi
{
  echo "name:      $NAME"
  echo "date:      $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "host:      $HOST"
  echo "database:  appdb (pg_dump custom format)"
  echo "image_tag: $IMAGE_TAG"
  echo "files (bytes, sha256, name):"
  for f in appdb.dump logs.tar.gz; do
    printf '  %s  %s  %s\n' "$(stat -c %s "$STAGE/$f")" "$(sha256sum "$STAGE/$f" | cut -d' ' -f1)" "$f"
  done
} > "$STAGE/manifest.txt"

# 4. Bundle (written to a temp name, then renamed, so partial files are never kept)
tar -C "$WORK" -cf "$WORK/$NAME.tar" "$NAME"
chmod 600 "$WORK/$NAME.tar"
mv "$WORK/$NAME.tar" "$ARCHIVE"
SIZE="$(stat -c %s "$ARCHIVE")"
log "created $ARCHIVE ($SIZE bytes)"

# 5. Upload
if [ -n "$S3_BUCKET" ]; then
  log "uploading to $S3_URI"
  aws s3 cp "$ARCHIVE" "$S3_URI" --sse AES256 --only-show-errors \
    || die "upload to $S3_URI failed"
  remote_size="$(aws s3api head-object --bucket "$S3_BUCKET" \
    --key "${S3_PREFIX}/${HOST}/${NAME}.tar" --query ContentLength --output text)" \
    || die "uploaded object not found: $S3_URI"
  [ "$remote_size" = "$SIZE" ] || die "size mismatch on S3 (local $SIZE, remote $remote_size)"
  log "upload verified: $S3_URI"
else
  log "S3_BUCKET is empty: local-only backup (not uploaded)"
fi

# 6. Local retention
old="$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'app-backup-*.tar' -mtime +"$KEEP_DAYS" -print -delete)"
if [ -n "$old" ]; then
  log "deleted old local backups (>${KEEP_DAYS} days):"
  printf '  %s\n' "${old//$'\n'/$'\n'  }"
fi

log "done"
echo "BACKUP_FILE=$ARCHIVE"
