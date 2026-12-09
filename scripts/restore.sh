#!/usr/bin/env bash
# Restore appdb (and optionally the logs) from a backup made by backup.sh.
#
# !! THIS OVERWRITES DATA !!  Every object in the target database that is in
# the dump is dropped and recreated (pg_restore --clean --if-exists, in one
# transaction: on error nothing is changed). Rows written after the backup
# are lost. Take a fresh backup first if in doubt.
#
# Usage: restore.sh [--yes] [--logs] <backup.tar | s3://bucket/key.tar>
#   --yes    do not ask for confirmation
#   --logs   also extract logs.tar.gz into $DEPLOY_PATH (existing files are overwritten)
#
# Environment (optional):
#   DEPLOY_PATH   /var/www/html/microservices-devops.app/devops-microservices-demo
#   COMPOSE_FILE  $DEPLOY_PATH/docker-compose.yml
#   RESTORE_CONTAINER  if set, restore into this docker container (postgres, user app,
#                      db appdb) instead of using compose. Used for restore tests.
set -euo pipefail

DEPLOY_PATH="${DEPLOY_PATH:-/var/www/html/microservices-devops.app/devops-microservices-demo}"
COMPOSE_FILE="${COMPOSE_FILE:-$DEPLOY_PATH/docker-compose.yml}"
RESTORE_CONTAINER="${RESTORE_CONTAINER:-}"
ASSUME_YES=0
WITH_LOGS=0
SOURCE=""

log() { echo "[$(date -u +%FT%TZ)] $*"; }
die() { log "ERROR: $*" >&2; exit 1; }

for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=1 ;;
    --logs) WITH_LOGS=1 ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option: $arg" ;;
    *) [ -z "$SOURCE" ] || die "only one backup can be given"; SOURCE="$arg" ;;
  esac
done
[ -n "$SOURCE" ] || die "usage: restore.sh [--yes] [--logs] <backup.tar | s3://bucket/key.tar>"

pg() {  # run a command inside the postgres container, stdin passed through
  if [ -n "$RESTORE_CONTAINER" ]; then
    docker exec -i "$RESTORE_CONTAINER" "$@"
  else
    docker compose -f "$COMPOSE_FILE" exec -T postgres "$@"
  fi
}

command -v docker >/dev/null 2>&1 || die "docker is not installed"
[ -n "$RESTORE_CONTAINER" ] || [ -f "$COMPOSE_FILE" ] || die "compose file not found: $COMPOSE_FILE"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Fetch
case "$SOURCE" in
  s3://*)
    command -v aws >/dev/null 2>&1 || die "aws CLI is required for s3:// sources"
    log "downloading $SOURCE"
    aws s3 cp "$SOURCE" "$WORK/backup.tar" --only-show-errors || die "download failed"
    TAR="$WORK/backup.tar" ;;
  *)
    [ -f "$SOURCE" ] || die "backup file not found: $SOURCE"
    TAR="$SOURCE" ;;
esac

tar -C "$WORK" -xf "$TAR" || die "not a valid backup archive: $SOURCE"
DIR="$(find "$WORK" -mindepth 1 -maxdepth 1 -type d | head -n1)"
[ -n "$DIR" ] && [ -f "$DIR/appdb.dump" ] || die "archive has no appdb.dump"

# Verify checksums from the manifest (lines: "  <bytes>  <sha256>  <file>")
if [ -f "$DIR/manifest.txt" ]; then
  while read -r _ sum file; do
    [ -f "$DIR/$file" ] || continue
    [ "$(sha256sum "$DIR/$file" | cut -d' ' -f1)" = "$sum" ] || die "checksum mismatch for $file"
  done < <(grep -E '^  [0-9]+  [0-9a-f]{64}  ' "$DIR/manifest.txt")
  log "checksums OK"
  sed 's/^/  /' "$DIR/manifest.txt" | head -n 5
fi

# Refuse if the database is unreachable
pg pg_isready -U app -d appdb -q </dev/null || die "database appdb is not reachable (is the postgres service running?)"

echo
echo "WARNING: this OVERWRITES the contents of database appdb with the backup"
echo "         ${SOURCE}"
[ "$WITH_LOGS" = 1 ] && echo "         and overwrites files in $DEPLOY_PATH/logs"
if [ "$ASSUME_YES" != 1 ]; then
  answer=""
  read -r -p "Type 'yes' to continue: " answer || true
  [ "$answer" = "yes" ] || die "aborted, nothing was changed"
fi

log "restoring appdb"
pg pg_restore -U app -d appdb --clean --if-exists --single-transaction --no-owner < "$DIR/appdb.dump" \
  || die "pg_restore failed; the database was left unchanged (single transaction)"
log "database restored"

if [ "$WITH_LOGS" = 1 ]; then
  [ -f "$DIR/logs.tar.gz" ] || die "archive has no logs.tar.gz"
  tar -C "$DEPLOY_PATH" -xzf "$DIR/logs.tar.gz" || die "could not extract logs into $DEPLOY_PATH"
  log "logs extracted into $DEPLOY_PATH/logs"
fi
log "done"
