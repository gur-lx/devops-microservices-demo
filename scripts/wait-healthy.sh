#!/usr/bin/env bash
# Waits until every container of a docker compose project is running and, for
# containers that define a healthcheck, healthy. Then probes the site through
# the frontend container. Exits non-zero (after printing `docker compose ps`
# and the last 50 log lines of each bad service) if that does not happen in time.
#
# Run it on the deployment server, in the directory holding docker-compose.yml:
#   ./wait-healthy.sh [timeout_seconds] [interval_seconds]
#
# Env overrides: FRONTEND_SERVICE (default: frontend), PROBE_PATHS
# (space-separated, default: "/ /gateway-health").
set -u

TIMEOUT="${1:-180}"
INTERVAL="${2:-5}"
FRONTEND_SERVICE="${FRONTEND_SERVICE:-frontend}"
PROBE_PATHS="${PROBE_PATHS:-/ /gateway-health}"

BAD_SERVICES=""

# Sets BAD_SERVICES to the compose services that are not yet running/healthy.
# Returns 0 when everything is up, 1 otherwise (including "no containers").
check_once() {
  local ids id service state health
  BAD_SERVICES=""
  ids="$(docker compose ps -q 2>/dev/null)" || return 1
  [ -n "$ids" ] || return 1
  for id in $ids; do
    service="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$id" 2>/dev/null)"
    state="$(docker inspect -f '{{.State.Status}}' "$id" 2>/dev/null)"
    health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id" 2>/dev/null)"
    if [ "$state" != "running" ] || { [ "$health" != "none" ] && [ "$health" != "healthy" ]; }; then
      BAD_SERVICES="$BAD_SERVICES $service"
    fi
  done
  [ -z "$BAD_SERVICES" ]
}

report_failure() {
  local svc
  echo "ERROR: $1" >&2
  docker compose ps >&2 || true
  for svc in $BAD_SERVICES; do
    echo "---- last 50 log lines of $svc ----" >&2
    docker compose logs --no-color --tail 50 "$svc" >&2 || true
  done
  exit 1
}

deadline=$((SECONDS + TIMEOUT))
until check_once; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    report_failure "containers not running/healthy after ${TIMEOUT}s:${BAD_SERVICES:- (no containers found)}"
  fi
  echo "Waiting for:${BAD_SERVICES:- (containers to appear)}"
  sleep "$INTERVAL"
done
echo "All containers are running and healthy."

for path in $PROBE_PATHS; do
  ok=0
  # The frontend may report healthy a moment before the gateway answers, so retry briefly.
  for _ in 1 2 3 4 5 6; do
    if docker compose exec -T "$FRONTEND_SERVICE" wget -qO- "http://127.0.0.1:8080$path" >/dev/null 2>&1; then
      ok=1
      break
    fi
    sleep "$INTERVAL"
  done
  if [ "$ok" -ne 1 ]; then
    BAD_SERVICES="$FRONTEND_SERVICE"
    report_failure "GET $path through the $FRONTEND_SERVICE container failed"
  fi
  echo "OK: $path"
done
echo "Deployment is healthy."
