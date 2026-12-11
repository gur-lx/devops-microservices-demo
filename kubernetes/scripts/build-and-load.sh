#!/usr/bin/env bash
# Build the 14 images exactly like Jenkins does (context ./services) with the tag "local"
# and load them into the kind cluster. Run from anywhere; it changes to the repository root.
set -euo pipefail

CLUSTER="${CLUSTER:-msdemo}"
TAG="${TAG:-local}"
REGISTRY="${REGISTRY:-docker.io/gurlx}"
SERVICES=(frontend api-gateway user-service product-service order-service cart-service
  inventory-service payment-service notification-service review-service auth-service
  shipping-service search-service analytics-service)

cd "$(dirname "$0")/../.."

for svc in "${SERVICES[@]}"; do
  echo "== $svc"
  docker build -q -f "./services/$svc/Dockerfile" -t "$REGISTRY/$svc:$TAG" ./services
  kind load docker-image "$REGISTRY/$svc:$TAG" --name "$CLUSTER"
done
echo "Built and loaded ${#SERVICES[@]} images with tag $TAG."
