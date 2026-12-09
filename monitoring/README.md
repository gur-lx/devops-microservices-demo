# Monitoring stack: Prometheus + Loki + Grafana

Observability for the deployed app, split across two locations:

- **On the deploy server** (`monitoring/docker-compose.yml`): **Prometheus**
  scrapes metrics (container resource usage via cAdvisor, host stats via
  node-exporter), and **Loki** collects logs shipped by **Promtail** (which
  tails every container's logs via the Docker socket).
- **On your local machine** (`monitoring/grafana-local/docker-compose.yml`):
  **Grafana** — just the dashboard UI, querying the server's Prometheus/Loki
  over the network. Grafana itself never touches the server or its Docker
  socket.

This split exists because Grafana is one of the heavier pieces of this
stack, and the deploy server (a t3.micro, ~1GB RAM, already running 14
microservices + nginx-proxy + acme-companion) has no headroom to spare — we
already spent a good while debugging OOM crash-loops on this box. Moving
Grafana off it entirely, onto your own machine, removes that risk and gives
you a snappier dashboard besides.

## 1. Server-side: Prometheus + Loki + Promtail

Run on the deploy server:
```bash
cd monitoring
docker compose up -d
```

Open these ports in the deploy server's security group, **restricted to
your own home/office IP** (not `0.0.0.0/0`) — neither Prometheus nor Loki
has authentication built in:
- `9090` (Prometheus)
- `3100` (Loki)

(`8081`/cAdvisor doesn't need to be open externally — only Prometheus, which
runs on the same box, needs to reach it, over the internal Docker network.)

## 2. Local: Grafana

Run on your own machine:
```bash
cd monitoring/grafana-local
docker compose up -d
```

Open `http://localhost:3000`, log in `admin` / `changeme`, and **change the
password immediately** when prompted — this matters more once the server's
ports are reachable from your home IP.

Both **Prometheus** and **Loki** datasources are already provisioned
automatically, pointed at the deploy server's public IP (see
`grafana-local/provisioning/datasources/datasources.yml`) — no manual "Add
data source" needed. If the deploy server's IP ever changes, update that
file and restart this container.

## Service metrics and alerts
**What is exposed.** Every Node service (the gateway and the 12 backend
services) answers `GET /metrics` in Prometheus text format:
`http_requests_total{service,method,route,status}`,
`http_request_duration_seconds{service,method,route}` (histogram),
`process_uptime_seconds{service}` and `nodejs_heap_used_bytes{service}`.
`route` is the Express route pattern (for example `/items/:id`), `unmatched`
for 404s, and the api prefix (for example `/api/users`) for requests the
gateway proxies. `/metrics` and `/health` are not counted.

**Not public.** nginx in the frontend only forwards `/api/`, `/gateway-health`,
`/version` and `/api-docs`, and the gateway answers 404 to any `/api/.../metrics`
path, so the endpoints are reachable only from inside the Docker network.

**How Prometheus reaches the services.** The `services` job in
`prometheus/prometheus.yml` scrapes `<service>:<port>/metrics` every 15s by
container name. The Prometheus container joins the application network
`devops-microservices-demo_app-net` (external network in
`monitoring/docker-compose.yml`), so **start the app stack first**, then
`docker compose up -d` in `monitoring/`. Check `http://<server>:9090/targets`.
Alert rules (`ServiceDown`, `HighErrorRate`, `HighLatencyP95`) are in
`prometheus/alerts.yml`; see them under Alerts in the Prometheus UI.

**Dashboard.** In local Grafana open Dashboards, then
"Microservices — Service metrics" (`ms-services`): requests/s, 5xx rate,
p50/p95 latency, top routes and uptime per service.

**Google Chat notifications.** Grafana (local) sends the alerts; its
provisioning is in `grafana-local/provisioning/alerting/` (contact point
`google-chat`, rules `ServiceDown` and `HighErrorRate`). Create an incoming
webhook in the Chat space and start Grafana with it:
```bash
cd monitoring/grafana-local
GOOGLE_CHAT_WEBHOOK_URL='https://chat.googleapis.com/v1/spaces/...' docker compose up -d
```
(or put it in a `.env` file next to the compose file; never commit it).
Without the variable, Grafana starts but skips alerting provisioning,
because the contact point needs a URL.

**Test an alert.** On the server run `docker stop devops-microservices-demo-review-service-1`
(adjust the name with `docker ps`). After about 1 minute Prometheus shows
`ServiceDown` firing and Grafana posts to Google Chat (rule evaluation 1m,
`for` 1m). Start the container again to see it resolve.

## Main dashboard: "Microservices Platform - learning.run.place"

`grafana-local/provisioning/dashboards/microservices-demo.json` (uid `microservices-demo`)
is the one-page overview. Links at the top open the detailed `ms-*` dashboards.

| Row | What it shows | Source |
|---|---|---|
| Overview | services up (of 13), containers, requests/s, 5xx error rate, p95 latency, host CPU/memory/disk | Prometheus |
| Business | payments paid/declined, revenue, success rate, orders, sign-ups, failed and rate-limited logins; payments and revenue over time, decline reasons, card brands, checkout outcomes, latest payments | Loki (app log files) |
| Service health | requests/s, 5xx/s and p95 latency per service, top routes, status codes, service up/down, heap per service | Prometheus (`/metrics`) |
| Containers and host | memory/CPU/network per container, host CPU by mode, host network | Prometheus (cAdvisor, node-exporter) |
| Logs | container logs, auth events | Loki |

Counts in the Business row cover the time range picked at the top right.
The route and status-code tables count since each service last started.

## Business metrics from the app's log files

payment-service, order-service and auth-service write JSON lines to
`payments.log`, `orders.log` and `auth.log` in the `logs/` folder next to the
app's `docker-compose.yml` on the server. Promtail's `app-logs` job tails that
folder (mounted read-only at `/app-logs`) and sends the lines to Loki with these
labels only: `job="app-logs"`, `log` (payments | orders | auth), `service` and
`event`. Everything else (amount, status, brand, user id, ...) stays in the line
and is read at query time with `| json`. The files never contain a full card
number, CVC, password or password hash; payments carry only the brand and last 4 digits.

The host folder defaults to `/var/www/html/microservices-devops.app/devops-microservices-demo/logs`.
Override it with `APP_LOGS_DIR=/path/to/logs` when starting this stack.
Promtail keeps its read position in the `promtail_positions` volume, so a
restart does not send the files to Loki twice.

Example LogQL queries (Explore → Loki):

```logql
# Revenue of successful payments in the selected range
sum(sum_over_time({job="app-logs",log="payments",event="payment"} | json | status="succeeded" | unwrap amount [$__range]))

# Declined payments by reason
sum by (failureCode) (count_over_time({job="app-logs",log="payments",event="payment"} | json | status="declined" [$__range]))

# Failed logins
sum(count_over_time({job="app-logs",log="auth",event="login"} | json | success="false" [$__range]))
```

After pulling these changes on the server, recreate Promtail so it picks up the
new mount and job: `docker compose up -d promtail` in `monitoring/`.

## Getting dashboards without building your own

Rather than building panels from scratch, import these well-known community
dashboards (Grafana → Dashboards → New → Import → paste the ID):

- **1860** — Node Exporter Full (host CPU/mem/disk/network)
- **14282** — cAdvisor / Docker container metrics
- Explore tab → select the **Loki** datasource → query
  `{container="devops-microservices-demo-frontend-1"}` (or any other
  container name) to see live logs, filterable by container

## Why this works even though Grafana is "remote"

Grafana only needs to reach Prometheus's and Loki's HTTP APIs — it doesn't
need to be on the same host or even the same network as what it's
monitoring. The server's Prometheus does the actual scraping of local
containers (that part stays local to the server, as it must), and Loki
receives log pushes from the local Promtail — Grafana just queries both
over the internet afterward, the same way any client hits a public API.
