#!/usr/bin/env bash
# End-to-end check through a port-forward to the frontend Service.
# Usage: smoke-test.sh [local-port]   (default 18080)
set -euo pipefail

NS="${NS:-microservices}"
PORT="${1:-18080}"
BASE="http://127.0.0.1:$PORT"
JAR="$(mktemp)"
USER_NAME="smoke$RANDOM$RANDOM"
fail=0

kubectl -n "$NS" port-forward svc/frontend "$PORT:8080" >/dev/null 2>&1 &
PF=$!
trap 'kill $PF 2>/dev/null || true; rm -f "$JAR"' EXIT
for _ in $(seq 1 30); do
  curl -fs -o /dev/null "$BASE/" && break
  sleep 1
done

check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; else echo "FAIL $1 (expected $2, got $3)"; fail=1; fi
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

check "GET /" 200 "$(code "$BASE/")"
check "GET /gateway-health" 200 "$(code "$BASE/gateway-health")"
count="$(curl -s "$BASE/api/products" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)))')"
check "GET /api/products count" 12 "$count"

json=(-H 'Content-Type: application/json')
check "register" 201 "$(code -c "$JAR" -b "$JAR" "${json[@]}" -d "{\"username\":\"$USER_NAME\",\"password\":\"Passw0rd!123\",\"email\":\"$USER_NAME@example.com\"}" "$BASE/api/auth/register")"
check "login" 200 "$(code -c "$JAR" -b "$JAR" "${json[@]}" -d "{\"username\":\"$USER_NAME\",\"password\":\"Passw0rd!123\"}" "$BASE/api/auth/login")"
check "add to cart" 201 "$(code -c "$JAR" -b "$JAR" "${json[@]}" -d '{"productId":1,"quantity":1}' "$BASE/api/cart")"

card_ok='{"card":{"number":"4242 4242 4242 4242","expMonth":12,"expYear":2030,"cvc":"123","name":"Smoke Test"}}'
card_bad='{"card":{"number":"4000 0000 0000 0002","expMonth":12,"expYear":2030,"cvc":"123","name":"Smoke Test"}}'
check "checkout declined card" 402 "$(code -c "$JAR" -b "$JAR" "${json[@]}" -d "$card_bad" "$BASE/api/orders/checkout")"
check "checkout valid card" 201 "$(code -c "$JAR" -b "$JAR" "${json[@]}" -d "$card_ok" "$BASE/api/orders/checkout")"

exit "$fail"
