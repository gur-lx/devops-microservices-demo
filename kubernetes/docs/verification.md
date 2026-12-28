# Verification

## Static validation (done)

| Check | Command | Result |
|---|---|---|
| Render | `kubectl kustomize kubernetes/overlays/{local,production}` and `base` | renders without errors |
| Schema | `... \| docker run --rm -i ghcr.io/yannh/kubeconform:latest -strict -summary -ignore-missing-schemas -kubernetes-version 1.31.0 -` | `114 resources ... Valid: 114, Invalid: 0, Errors: 0` (local + production); `57 / 57 valid` for base |
| Shell scripts | `docker run --rm -v $PWD:/mnt koalaman/shellcheck:stable kubernetes/scripts/*.sh` | no findings |
| No literal secrets | `kubectl kustomize kubernetes/overlays/production \| grep -iE "password\|secret\|JWT"` | only `secretKeyRef` / `name: app-secrets` and `DATABASE_URL: postgres://app:$(POSTGRES_PASSWORD)@postgres:5432/appdb` |

Rendered production overlay: 1 Namespace, 1 ConfigMap, 14 Deployments, 1 StatefulSet, 16 Services
(14 + `postgres` + `postgres-headless`), 3 HPAs, 4 PDBs, 1 Ingress, 16 NetworkPolicies.

## Container-level checks (done, plain Docker, same security settings as the manifests)

| Check | Result |
|---|---|
| `sh` and `sleep` exist in the images (needed by `preStop: sleep 5`) | frontend (nginx-unprivileged): `/bin/sh`, `/bin/sleep`, uid 101. api-gateway (node:20-alpine): `/bin/sh`, `/bin/sleep`, uid 1000 |
| frontend with `--read-only --tmpfs /tmp --cap-drop ALL -u 101` | starts, `GET /` and `GET /shop` return 200. No other writable path needed, so only an `emptyDir` on `/tmp` is mounted |
| api-gateway with `--read-only --tmpfs /tmp --cap-drop ALL -u 1000` | logs `api-gateway listening on 8080`. Without `JWT_SECRET` of 16+ characters it exits 1 |
| postgres:16-alpine with `--read-only`, `-u 70`, tmpfs on `/tmp`, `/var/run/postgresql` and the data dir, `PGDATA` subdirectory | `pg_isready -U app -d appdb`: accepting connections |

## Cluster test on kind (done, 14 December 2026)
Single-node kind cluster `msdemo` (kind v0.33.0, Kubernetes v1.37.0, metrics-server, ingress-nginx), host
ports 18081/18443 (`HTTP_PORT=18081 HTTPS_PORT=18443 INSTALL_INGRESS=1 kubernetes/scripts/kind-up.sh`), after
raising `fs.inotify.max_user_instances` to 512. Images built and loaded with `build-and-load.sh`, then
`kubectl apply -k kubernetes/overlays/local`. Full console output: [`kind-test-2026-12-14.log`](kind-test-2026-12-14.log).

| Check | Method | Result |
|---|---|---|
| Pods ready | `kubectl -n microservices wait --for=condition=Ready pod --all` | 15/15 Ready (14 Deployments + `postgres-0`), 0 restarts, about 70 s after apply |
| Ingress | `curl http://localhost:18081/` and `/gateway-health` | 200, `{"status":"ok","service":"api-gateway"}` |
| Smoke test | `kubernetes/scripts/smoke-test.sh` | 8/8 PASS (12 products, register 201, login 200, cart 201, declined card 402, checkout 201) |
| NetworkPolicy | unlabelled `curlimages/curl` pod calls `api-gateway:8080`, `product-service:3002`, `postgres:5432` | all three time out (curl exit 28): blocked by `default-deny-ingress` |
| Zero-downtime rollout | `ab -t 45 -c 10` on `/api/products` through the Ingress while `rollout restart` of `api-gateway` and `product-service` (2 replicas each) | 14,138 requests, **0 failed**, 314 req/s, p95 94 ms, longest 2.6 s |
| Rollback | `kubectl rollout undo deployment/api-gateway` | revision 2 restored as revision 3, rollout complete |
| HPA | `ab -t 150 -c 50` on `/api/products`, HPAs starting at 1 replica | `product-service` 1→4 (15 s)→5 (30 s), `api-gateway` 1→4 (30 s)→5 (45 s); `order-service` unchanged (not called); 49,175 requests, 0 failed |
| Self-healing | delete the `user-service` pod | replacement Running and Ready within 25 s |
| Idle footprint | `kubectl top pods` before load | about 239 MiB for the 15 pods |

The cluster was deleted afterwards with `kubernetes/scripts/kind-down.sh`.

Note on NetworkPolicies: kind's default CNI enforces them, so in-cluster load generators without an allowed
label are blocked. The load tests above therefore went through the ingress controller, which is allowed.

### Commands (as run)
```bash
sudo sysctl fs.inotify.max_user_instances=512
HTTP_PORT=18081 HTTPS_PORT=18443 INSTALL_INGRESS=1 kubernetes/scripts/kind-up.sh
kubernetes/scripts/build-and-load.sh
kubectl create namespace microservices
kubectl -n microservices create secret generic app-secrets \
  --from-literal=POSTGRES_PASSWORD="$(openssl rand -hex 16)" --from-literal=JWT_SECRET="$(openssl rand -hex 32)"
kubectl apply -k kubernetes/overlays/local
kubectl -n microservices wait --for=condition=Ready pod --all --timeout=420s
kubernetes/scripts/smoke-test.sh
ab -t 45 -n 1000000 -c 10 http://localhost:18081/api/products &   # during:
kubectl -n microservices rollout restart deployment/api-gateway deployment/product-service
kubectl -n microservices rollout undo deployment/api-gateway
ab -t 150 -n 10000000 -c 50 http://localhost:18081/api/products & watch kubectl -n microservices get hpa
kubernetes/scripts/kind-down.sh
```
