#!/usr/bin/env bash
# Create a local kind cluster "msdemo", install metrics-server (for the HPAs) and,
# with INSTALL_INGRESS=1, ingress-nginx. Host ports HTTP_PORT (default 8081) and HTTPS_PORT (default 8443)
# map to the ingress controller; override them if those ports are taken.
set -euo pipefail

CLUSTER="${CLUSTER:-msdemo}"
HTTP_PORT="${HTTP_PORT:-8081}"
HTTPS_PORT="${HTTPS_PORT:-8443}"
METRICS_URL="https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml"
INGRESS_URL="https://raw.githubusercontent.com/kubernetes/ingress-nginx/main/deploy/static/provider/kind/deploy.yaml"

if grep -qx "$CLUSTER" < <(kind get clusters 2>/dev/null); then
  echo "kind cluster '$CLUSTER' already exists"
else
  cat <<YAML | kind create cluster --name "$CLUSTER" --config -
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
    kubeadmConfigPatches:
      - |
        kind: InitConfiguration
        nodeRegistration:
          kubeletExtraArgs:
            node-labels: "ingress-ready=true"
    extraPortMappings:
      - containerPort: 80
        hostPort: $HTTP_PORT
        protocol: TCP
      - containerPort: 443
        hostPort: $HTTPS_PORT
        protocol: TCP
YAML
fi

kubectl config use-context "kind-$CLUSTER" >/dev/null

echo "Installing metrics-server..."
kubectl apply -f "$METRICS_URL"
# kind kubelets use self-signed certificates.
margs="$(kubectl -n kube-system get deploy metrics-server -o jsonpath='{.spec.template.spec.containers[0].args}')"
if [[ "$margs" != *kubelet-insecure-tls* ]]; then
  kubectl -n kube-system patch deployment metrics-server --type=json \
    -p '[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]'
fi

if [ "${INSTALL_INGRESS:-0}" = "1" ]; then
  echo "Installing ingress-nginx..."
  kubectl apply -f "$INGRESS_URL"
  kubectl -n ingress-nginx wait --for=condition=Ready pod -l app.kubernetes.io/component=controller --timeout=180s
fi

kubectl -n kube-system rollout status deployment/metrics-server --timeout=120s
echo "Cluster '$CLUSTER' is ready."
