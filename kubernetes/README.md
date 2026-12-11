# Kubernetes setup (alternative to Docker Compose)

This folder deploys the same 14 application services and PostgreSQL on Kubernetes with plain
manifests and [Kustomize](https://kustomize.io/) (built into `kubectl`). No Helm.

**The Docker Compose setup is unchanged and remains the production deployment.** Jenkins still builds
the images and deploys with `docker-compose.prod.yml`. Nothing outside `kubernetes/` (plus a short
section in `GUIDE.md`) was modified. The images are the same ones (`docker.io/gurlx/<service>:<tag>`).

## Docker Compose (current) vs Kubernetes (this folder)

| Topic | Docker Compose (current) | Kubernetes (this folder) |
|---|---|---|
| Scaling | Fixed, one container per service; scaling means editing the file | `replicas` per Deployment plus HorizontalPodAutoscaler (api-gateway, product-service, order-service: 2 to 5 pods at 70% CPU) |
| Self-healing | `restart: unless-stopped` restarts a crashed container on the same host | Liveness probes restart hung pods, readiness probes remove unready pods from the Service, failed pods are rescheduled onto other nodes |
| Rolling updates | `docker compose up -d` recreates containers, a short outage per service is possible | `RollingUpdate` with `maxUnavailable: 0`, `maxSurge: 1`, readiness gates and a `preStop` sleep: new pods must be Ready before old ones stop |
| Rollback | Re-run the Jenkins rollback job with an older tag | `kubectl rollout undo deployment/<name>` (revision history kept) |
| Secrets | `.env` file written by Jenkins on the server | `Secret app-secrets` created with `kubectl create secret`, referenced with `secretKeyRef`; never in git |
| Networking | One bridge network `app-net`, DNS by service name; nginx-proxy + acme-companion for TLS | Service per workload (same names, so `frontend/nginx.conf` works unchanged), Ingress for HTTP(S), NetworkPolicies (default deny plus explicit allow rules) |
| Storage | Bind mount `./data/postgres`, `./logs` on the host | PostgreSQL StatefulSet with a 1Gi PersistentVolumeClaim; logs go to an `emptyDir` (stdout/stderr remain the main log channel) |
| Monitoring | Prometheus scrapes container names from `monitoring/prometheus` | Pods carry `prometheus.io/scrape/port/path` annotations; metrics-server feeds the HPAs; NetworkPolicy allows a `monitoring` namespace to scrape |
| Cost / complexity | One host, a few files, easy to understand | Needs a cluster (managed or self-run), more objects to learn; pays off with several nodes, autoscaling and zero-downtime requirements |

## Architecture

```
Internet -> Ingress (nginx, host learning.run.place)
              -> Service frontend :8080  (nginx-unprivileged, proxies /api/ to api-gateway)
                   -> Service api-gateway :8080 -> the 12 backend Services
                                                     (user 3001, product 3002, order 3003, cart 3004,
                                                      inventory 3005, payment 3006, notification 3007,
                                                      review 3008, auth 3009, shipping 3010, search 3011,
                                                      analytics 3012)
                   -> Service postgres :5432 (StatefulSet postgres-0 + PVC), used by user, product, order,
                                                      cart, inventory, payment and auth services
```

Objects (all in namespace `microservices`, label `app.kubernetes.io/part-of: microservices-demo`):

| File (`base/`) | Objects |
|---|---|
| `namespace.yaml` | Namespace `microservices` |
| `configmap.yaml` | ConfigMap `app-config`: all `*_SERVICE_URL`, `ADMIN_USERNAMES`, `BUILD_DOMAIN`, `LOG_DIR` |
| `secret.example.yaml` | Example of Secret `app-secrets` (`POSTGRES_PASSWORD`, `JWT_SECRET`). **Not** in the kustomization |
| `postgres.yaml` | StatefulSet `postgres` (postgres:16-alpine, 1Gi PVC, `PGDATA` in a subdirectory, `pg_isready` probes), headless Service `postgres-headless`, Service `postgres` |
| `<service>.yaml` (14) | One Deployment and one ClusterIP Service each. Service names equal the Compose names |
| `hpa.yaml` | HPAs (`autoscaling/v2`) for api-gateway, product-service, order-service |
| `pdb.yaml` | PodDisruptionBudgets (`minAvailable: 1`) for frontend, api-gateway, product-service, order-service |
| `ingress.yaml` | Ingress for the frontend (`ingressClassName: nginx`; TLS via cert-manager is shown as a comment) |
| `networkpolicy.yaml` | Default-deny ingress plus allow rules (see below) |

### Deployment design

* **Zero-downtime rollouts**: `RollingUpdate` with `maxUnavailable: 0` and `maxSurge: 1`; `readinessProbe`
  and `livenessProbe` on `/health` (frontend: `/` on 8080); a `startupProbe` for the seven services that
  run database migrations at start; `preStop: sleep 5` lets endpoints and kube-proxy drop the pod before
  it gets SIGTERM; `terminationGracePeriodSeconds: 30`. Services started through the shared `service-kit` close their HTTP server and DB pool on SIGTERM.
* **Security**: `runAsNonRoot`, `runAsUser` 1000 (node services) / 101 (frontend) / 70 (postgres),
  `allowPrivilegeEscalation: false`, `capabilities.drop: [ALL]`, `seccompProfile: RuntimeDefault` and
  `readOnlyRootFilesystem: true` everywhere. Writable paths are `emptyDir`s: `/app/logs` for the Node
  services, `/tmp` for the frontend (nginx-unprivileged keeps its pid file and temp files there; checked by running the
  image with a read-only root and only `/tmp` writable), `/tmp` and `/var/run/postgresql` for postgres.
  No literal passwords: `DATABASE_URL` is `postgres://app:$(POSTGRES_PASSWORD)@postgres:5432/appdb`,
  Kubernetes expands `$(POSTGRES_PASSWORD)` from the `secretKeyRef` variable defined just before it.
* **Resources**: requests 25m CPU / 64Mi, limits 250m / 192Mi (frontend 128Mi). Postgres 50m/128Mi to 500m/384Mi.
  Requests are required for the HPA CPU percentage.
* **NetworkPolicies** (ingress only; egress is open). Default deny, then:
  ingress controller (namespace `ingress-nginx`) to frontend; frontend to api-gateway; api-gateway to the
  12 backends; order to cart/inventory/payment; cart to product; auth to user; analytics to
  user/order/product/auth; the 7 DB services to postgres; every Node service also accepts scrapes from a
  namespace named `monitoring` (label `kubernetes.io/metadata.name=monitoring`). Adjust the namespace names
  if your ingress controller or Prometheus live elsewhere. The cluster CNI must enforce NetworkPolicy;
  otherwise the objects are accepted but have no effect.

## Prerequisites

* `kubectl` 1.27+ (Kustomize built in), a cluster with a default StorageClass, metrics-server (for the HPAs)
  and ingress-nginx (for the Ingress).
* Images in a registry the cluster can pull from (Jenkins already pushes `docker.io/gurlx/<service>:<tag>`).
* `JWT_SECRET` must be at least 16 characters (the gateway refuses to start otherwise).
  `POSTGRES_PASSWORD` is placed in a URL, so use URL-safe characters (hex is fine).

## Deploy

```bash
kubectl apply -f kubernetes/base/namespace.yaml
kubectl -n microservices create secret generic app-secrets \
  --from-literal=POSTGRES_PASSWORD="$(openssl rand -hex 16)" \
  --from-literal=JWT_SECRET="$(openssl rand -hex 32)"

# Production: pick the tag Jenkins built (see the comment in overlays/production/kustomization.yaml)
kubectl apply -k kubernetes/overlays/production
kubectl -n microservices wait --for=condition=Ready pod --all --timeout=300s
kubectl -n microservices get pods,svc,hpa,ingress
```

Preview without applying: `kubectl kustomize kubernetes/overlays/production`.
Set `ADMIN_USERNAMES` and `BUILD_DOMAIN` in `base/configmap.yaml` (or patch them in the overlay).

## Local test on kind

```bash
kubernetes/scripts/kind-up.sh                 # cluster "msdemo" + metrics-server (INSTALL_INGRESS=1 adds ingress-nginx)
kubernetes/scripts/build-and-load.sh          # builds the 14 images as docker.io/gurlx/<svc>:local, loads them into kind
kubectl create namespace microservices
kubectl -n microservices create secret generic app-secrets \
  --from-literal=POSTGRES_PASSWORD="$(openssl rand -hex 16)" --from-literal=JWT_SECRET="$(openssl rand -hex 32)"
kubectl apply -k kubernetes/overlays/local
kubectl -n microservices wait --for=condition=Ready pod --all --timeout=300s
kubernetes/scripts/smoke-test.sh              # port-forwards the frontend and runs the checks
kubernetes/scripts/kind-down.sh               # delete the cluster
```

`kind-up.sh` honours `CLUSTER`, `HTTP_PORT` (default 8081) and `HTTPS_PORT` (default 8443).
kind needs enough inotify instances (`fs.inotify.max_user_instances`, at least 512 is comfortable when
other kind clusters run); with the default of 128 the node container can fail to start.
The `local` overlay uses tag `local`, `imagePullPolicy: IfNotPresent`, HPA minimum 1 and an Ingress without host.

## Upgrade, rollback, scale

```bash
# New version built by Jenkins with tag 42
kubectl -n microservices set image deployment/api-gateway api-gateway=docker.io/gurlx/api-gateway:42
kubectl -n microservices rollout status deployment/api-gateway
# or re-apply an overlay whose `images:` list was updated (kustomize edit set image ...)

kubectl -n microservices rollout history deployment/api-gateway
kubectl -n microservices rollout undo deployment/api-gateway            # previous revision
kubectl -n microservices rollout undo deployment/api-gateway --to-revision=2

kubectl -n microservices scale deployment/cart-service --replicas=3     # manual scale (HPA-managed ones follow the HPA)
kubectl -n microservices rollout restart deployment/api-gateway
```

## Verify

```bash
kubectl kustomize kubernetes/overlays/production | docker run --rm -i ghcr.io/yannh/kubeconform:latest \
  -strict -summary -ignore-missing-schemas -kubernetes-version 1.31.0 -
docker run --rm -v "$PWD":/mnt koalaman/shellcheck:stable kubernetes/scripts/*.sh
kubectl -n microservices get hpa          # TARGETS shows CPU once metrics-server reports (about 1 minute)
```

Results of the checks done for this folder are in [docs/verification.md](docs/verification.md).

## Clean up

```bash
kubectl delete -k kubernetes/overlays/production        # PVC "data-postgres-0" is kept; delete it to drop the data
kubectl -n microservices delete pvc data-postgres-0
kubectl -n microservices delete secret app-secrets
```

## How it maps to the existing images and pipeline

* Images: unchanged. Each Deployment uses `docker.io/gurlx/<service>`; the tag comes from the `images:` list in the
  overlay (`latest` in `base`, `local` in the local overlay).
* Pipeline: Jenkins still deploys with Docker Compose. A later stage could, after the push stage, run
  `kubectl apply -k kubernetes/overlays/production` or `kubectl set image deployment/<svc> <svc>=docker.io/gurlx/<svc>:$BUILD_NUMBER`
  followed by `kubectl rollout status`, using a kubeconfig stored as a Jenkins credential. This is not wired up here.
* Not covered: monitoring stack (Prometheus/Grafana), backups of the PostgreSQL volume, TLS issuance
  (cert-manager), and the Compose-only `ci/` and `ansible/` tooling.
