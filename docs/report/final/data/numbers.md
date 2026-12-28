# Measured evidence (all numbers from commands run on 2026-12-14)

## Environment
- CPU: 11th Gen Intel(R) Core(TM) i5-11400H @ 2.70GHz (12 logical CPUs); RAM 15 GiB total (~4 GB free at start); shared with other unrelated containers, so absolute figures are noisy.
- Docker 29.1.3, Compose 2.40.3, Apache Bench 2.3, Node/Jest from repo `node_modules`.
- Stack: `docker compose -p reportload up -d --build` (dev `docker-compose.yml`, default env values, 15 containers all healthy), frontend on http://localhost:8090 (nginx -> api-gateway -> services -> postgres).

## Load test
Command per run: `ab -n 3000 -c C -e ab_<ep>_<C>.csv URL` (no keep-alive, C = 10, 25, 50, 100; 3 s pause between runs). Percentiles from the `-e` CSV. Endpoints need no authentication.
All 16 runs: 0 failed requests, 0 non-2xx responses. Note: ab runs on the same host as the stack, so figures are indicative; the c=25 dip vs c=10/50 is run-to-run noise on a shared machine.

| Endpoint | C | req/s | mean ms | p50 | p95 | p99 | max | failed | non-2xx |
|---|---|---|---|---|---|---|---|---|---|
| /api/products | 10 | 839.1 | 11.9 | 11 | 15 | 18 | 32 | 0 | 0 |
| /api/products | 25 | 676.5 | 37.0 | 36 | 46 | 55 | 117 | 0 | 0 |
| /api/products | 50 | 1051.9 | 47.5 | 44 | 64 | 69 | 95 | 0 | 0 |
| /api/products | 100 | 783.7 | 127.6 | 118 | 169 | 194 | 212 | 0 | 0 |
| /api/search?q=mouse | 10 | 880.9 | 11.4 | 11 | 14 | 16 | 19 | 0 | 0 |
| /api/search?q=mouse | 25 | 702.1 | 35.6 | 35 | 42 | 47 | 62 | 0 | 0 |
| /api/search?q=mouse | 50 | 998.7 | 50.1 | 47 | 65 | 71 | 77 | 0 | 0 |
| /api/search?q=mouse | 100 | 848.9 | 117.8 | 109 | 149 | 160 | 166 | 0 | 0 |
| /api/stats | 10 | 295.7 | 33.8 | 32 | 49 | 58 | 90 | 0 | 0 |
| /api/stats | 25 | 259.0 | 96.5 | 94 | 120 | 133 | 167 | 0 | 0 |
| /api/stats | 50 | 432.1 | 115.7 | 112 | 141 | 181 | 197 | 0 | 0 |
| /api/stats | 100 | 333.6 | 299.8 | 290 | 366 | 376 | 443 | 0 | 0 |
| /gateway-health | 10 | 1575.4 | 6.3 | 5 | 12 | 17 | 25 | 0 | 0 |
| /gateway-health | 25 | 1854.4 | 13.5 | 11 | 27 | 37 | 42 | 0 | 0 |
| /gateway-health | 50 | 2746.7 | 18.2 | 16 | 31 | 42 | 55 | 0 | 0 |
| /gateway-health | 100 | 1708.0 | 58.5 | 55 | 86 | 112 | 137 | 0 | 0 |

## Container resources
Idle: `docker stats --no-stream` before the test (after a few warm-up requests). Load: peak of 12 samples (3 per endpoint, taken 1.5 s into each c=100 run).
Totals: idle 253.1 MiB, under load (sum of per-container peaks) 595.5 MiB.

| Container | idle MiB | idle CPU% | peak MiB | peak CPU% |
|---|---|---|---|---|
| analytics-service-1 | 21.3 | 0.5 | 120.2 | 133.4 |
| api-gateway-1 | 16.6 | 0.0 | 63.0 | 119.6 |
| product-service-1 | 16.4 | 0.0 | 53.5 | 82.4 |
| order-service-1 | 16.2 | 0.0 | 51.3 | 40.2 |
| user-service-1 | 16.1 | 0.0 | 49.8 | 45.3 |
| search-service-1 | 15.3 | 0.0 | 48.1 | 50.0 |
| auth-service-1 | 17.7 | 0.0 | 46.9 | 43.6 |
| postgres-1 | 35.8 | 0.9 | 45.2 | 37.9 |
| frontend-1 | 11.3 | 0.0 | 21.9 | 278.4 |
| inventory-service-1 | 16.1 | 0.0 | 17.7 | 0.0 |
| cart-service-1 | 16.2 | 0.0 | 17.5 | 0.0 |
| payment-service-1 | 16.5 | 0.0 | 17.5 | 0.0 |
| shipping-service-1 | 12.8 | 0.0 | 14.4 | 4.0 |
| review-service-1 | 12.4 | 0.0 | 14.4 | 4.0 |
| notification-service-1 | 12.3 | 0.0 | 14.0 | 4.2 |

## Tests
Command: `npx jest --coverage --coverageReporters=json-summary --coverageReporters=text --json --outputFile=/tmp/jest.json`
- 11 suites, 366 tests, all passed, ~7 s.
- Coverage totals: statements 99.58%, branches 97.98%, functions 99.43%, lines 99.75%.
- Tests per file: analytics-service.test.js 6, api-gateway.test.js 42, auth-service.test.js 101, cart-service.test.js 30, inventory-service.test.js 16, order-service.test.js 39, payment-service.test.js 67, product-service.test.js 8, service-kit.test.js 32, simple-services.test.js 18, user-service.test.js 7
- Tests per service (simple-services split by describe block): analytics-service 6, api-gateway 42, auth-service 101, cart-service 30, inventory-service 16, notification-service 4, order-service 39, payment-service 67, product-service 8, review-service 5, search-service 5, shared 32, shipping-service 4, user-service 7

## Validation cases
Run with `python3 validate.py` (HTTP requests via the frontend on :8090): 23 passed, 0 failed of 23. Declined test card is 4000000000000002 (402 card_declined); out-of-stock case uses 20 x 27-inch Monitor (15 in stock) -> 409.

## Gantt basis
Git history starts 2026-09-09 (first commit); PRs #1-#41 span 2026-09-17 to 2026-12-11. Bars before 9 Sep (learning, Docker build), the November midterm report and the final-report phase are from the training schedule, not git (grey in the chart). Midterm report is dated November 2026 in midterm_report.tex; the milestone line at 30 Nov is approximate. The Monitoring bar is one day because all its commits are on 15 Sep.

## Not measured / caveats
- The Kubernetes kind test is NOT part of these load numbers; it was run separately on 14 Dec 2026 (kubernetes/docs/verification.md). - Load tests used plain HTTP on the local dev stack (no TLS, one replica each), not production. - Idle sample taken a few seconds after start-up plus 4 warm-up requests.
