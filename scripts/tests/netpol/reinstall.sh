#!/bin/bash
# Usage: reinstall.sh <true|false>
# Wipes k3s and all data, then installs OpenReplay EE from $OR_SRC (a repo checkout)
# with networkPolicy.enabled set for both the openreplay and databases charts.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
NP_WORK=${NP_WORK:-/tmp/np}   # runs, caches, image tar; outside the repo
NP=${1:?true or false}
export DOMAIN_NAME=${DOMAIN:?set DOMAIN to the OpenReplay domain}
SRC=${OR_SRC:-$HOME/or-np2}/scripts/helmcharts

if [ -x /usr/local/bin/k3s-uninstall.sh ]; then sudo /usr/local/bin/k3s-uninstall.sh; fi
sudo rm -rf /openreplay/storage

cd "$SRC"
git checkout -- vars.yaml   # fresh secrets for each install
SKIP_K8S_TOOLS=1 SKIP_OR_INSTALL=1 bash init.sh
# build-all.sh makes the tar. Without it, k3s pulls the published images.
if [ -f "$NP_WORK/imgs-all.tar" ]; then
  sudo k3s ctr images import "$NP_WORK/imgs-all.tar"
else
  echo "images: no $NP_WORK/imgs-all.tar, using published images"
fi
# offlineMigration: schema comes from the migration image built from the branch.
SKIP_K8S_INSTALL=1 SKIP_K8S_TOOLS=1 SKIP_ROTATE_SECRETS=1 \
  HELM_OPTIONS="-f $HOME/ee.yaml --set networkPolicy.enabled=$NP --set offlineMigration.enabled=true --timeout 20m" \
  bash init.sh
bash "$HERE/schema-fix.sh"
# S3 calls from api, spot, assets, storage, tasks and chalice go to
# https://DOMAIN (ORSecureAccess=true), so the box needs a real cert.
export HELM_REPOSITORY_CONFIG=$NP_WORK/helm-repos.yaml HELM_REPOSITORY_CACHE=$NP_WORK/helm-cache
helm upgrade --install cert-manager oci://quay.io/jetstack/charts/cert-manager \
  --namespace cert-manager --version v1.20.0 --create-namespace --set crds.enabled=true --wait
sed '/email:/d' "$SRC/clusterIssuer.yaml" | kubectl apply -f -
if kubectl -n app wait certificate/openreplay-ssl --for=condition=Ready --timeout=300s; then
  echo "cert: ready"
else
  echo "cert: NOT READY"; kubectl get certificate,challenge -A
fi
bash "$HERE/imds-setup.sh"
kubectl get netpol -A --no-headers | wc -l | xargs echo "networkpolicies:"
kubectl get pods -A --no-headers | awk '{print $4}' | sort | uniq -c
echo REINSTALL_DONE
