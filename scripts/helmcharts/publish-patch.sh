#!/usr/bin/env bash
# Publish patch charts from a release tag checkout.
# Usage: publish-patch.sh <src-checkout> <before-commit>
#
# A chart whose directory changed since <before-commit> is pushed as
# X.Y.N+1, where X.Y comes from the umbrella AppVersion and N is the
# highest X.Y.* tag in ECR. X.Y.0 (the release) is published by hand,
# and releases below 1.28 are not on OCI.
# Env: DRY_RUN=1 packages without pushing, DEST is the package dir.
set -euo pipefail
src=$1 before=$2
here=$(cd "$(dirname "$0")" && pwd)
repo=oci://public.ecr.aws/op3nr3play/helm

app=$(yq e .AppVersion "$src/scripts/helmcharts/openreplay/Chart.yaml")
[[ $app =~ ^v([0-9]+)\.([0-9]+)\.[0-9]+$ ]] || { echo "AppVersion '$app' is not vX.Y.Z"; exit 1; }
major=${BASH_REMATCH[1]} minor=${BASH_REMATCH[2]}
mm=$major.$minor
if ((major < 1 || (major == 1 && minor < 28))); then
  echo "$app: releases below 1.28 are not published to OCI, skipping"
  exit 0
fi
git -C "$src" cat-file -e "$before^{commit}" 2>/dev/null || { echo "before commit $before not found"; exit 1; }

for c in openreplay databases; do
  if git -C "$src" diff --quiet "$before" HEAD -- "scripts/helmcharts/$c"; then
    echo "$c: unchanged since $before, skipping"
    continue
  fi
  tags=$(aws ecr-public describe-images --region us-east-1 --repository-name "helm/$c" \
    --query 'imageDetails[].imageTags[]' --output text | tr -s '\t ' '\n')
  grep -qxF "$mm.0" <<<"$tags" || { echo "$c: $mm.0 is not published yet, publish the release by hand first"; exit 1; }
  n=$(grep -E "^$major\.$minor\.[0-9]+$" <<<"$tags" | cut -d. -f3 | sort -n | tail -1)
  v=$mm.$((n + 1))
  target=publish
  [[ ${DRY_RUN:-} == 1 ]] && target=package
  echo "$c: $target $v"
  make -s -C "$here" $target CHARTS=$c VERSION=$v SRC="$src/scripts/helmcharts" \
    OCI_REPO=$repo DEST="${DEST:-$PWD/dist}"
  if [[ $target == publish ]]; then
    helm show chart "$repo/$c" --version "$v" >/dev/null
    echo "$c: $v published"
  fi
done
