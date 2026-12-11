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

## Cluster test on kind: NOT possible on the machine used

`kubernetes/scripts/kind-up.sh` could not start a kind node (kind v0.33.0, node image kindest/node v1.37.0).
The node container's systemd exits immediately:

```
Failed to create control group inotify object: Too many open files
Failed to allocate manager object: Too many open files
Exiting PID 1...
```

`fs.inotify.max_user_instances` is 128 and other kind clusters on the host already use them; raising it needs root.
(A first attempt also failed because host port 8081 was taken; `HTTP_PORT`/`HTTPS_PORT` are now configurable.)
Therefore these were **not run**: pod readiness, smoke test, zero-downtime load test, HPA output, rollback demo.
No results are claimed for them.

### Commands to run on a machine where kind works

```bash
sudo sysctl fs.inotify.max_user_instances=512
kubernetes/scripts/kind-up.sh
kubernetes/scripts/build-and-load.sh
kubectl create namespace microservices
kubectl -n microservices create secret generic app-secrets \
  --from-literal=POSTGRES_PASSWORD="$(openssl rand -hex 16)" --from-literal=JWT_SECRET="$(openssl rand -hex 32)"
kubectl apply -k kubernetes/overlays/local
kubectl -n microservices wait --for=condition=Ready pod --all --timeout=300s
kubectl -n microservices get pods -o wide; kubectl -n microservices get svc
kubernetes/scripts/smoke-test.sh

# Zero downtime: in-cluster load while restarting two deployments
kubectl -n microservices run loadgen --restart=Never --image=curlimages/curl --command -- sh -c \
  'ok=0; bad=0; end=$(( $(date +%s) + 60 )); while [ $(date +%s) -lt $end ]; do
     c=$(curl -s -o /dev/null -w "%{http_code}" http://frontend:8080/api/products);
     if [ "$c" = 200 ]; then ok=$((ok+1)); else bad=$((bad+1)); fi; done; echo "ok=$ok non200=$bad"'
sleep 10
kubectl -n microservices rollout restart deployment/api-gateway deployment/product-service
kubectl -n microservices rollout status deployment/api-gateway
kubectl -n microservices rollout status deployment/product-service
kubectl -n microservices logs -f loadgen

kubectl -n microservices get hpa
kubectl -n microservices rollout history deployment/api-gateway
kubectl -n microservices rollout undo deployment/api-gateway
kubernetes/scripts/kind-down.sh
```

Note: with the `local` overlay the NetworkPolicy `allow-to-frontend` only admits the ingress controller, so the
`loadgen` pod (and `kubectl port-forward` on CNIs that enforce policy on it) may need a temporary allow rule,
for example `kubectl -n microservices delete networkpolicy default-deny-ingress` for the test. This was not exercised.
