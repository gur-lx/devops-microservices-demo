#!/usr/bin/env bash
# Delete the kind cluster created by kind-up.sh (and everything deployed in it).
set -euo pipefail
kind delete cluster --name "${CLUSTER:-msdemo}"
