#!/usr/bin/env bash
# Checks the generic (ops + DB) images that the helm charts deploy.
# Out of scope: our service images (public.ecr.aws/p1t3u8a3/*) and the
# kyverno controllers (ghcr.io/kyverno/*).
#
# Static checks (no network):
#   s1 no hashicorp/vault* or amazon/aws-cli image (vault is removed)
#   s2 no bitnamilegacy/* image (frozen upstream, no fixes)
#   s3 every generic image has an explicit tag, not :latest
#   s4 clickhouse client, server and subchart default use one tag
# Scan check (needs trivy, network):
#   v1 no CRITICAL vulnerability that has a fix
#   r1 kubectl images run as non-root uid with sh, kubectl, wc (needs docker)
#
# Needs: helm, templater, trivy (scan only).
# Usage: bash .github/tests/generic-images.sh [--static]
# TRIVY_IMAGE_SRC=docker,remote scans local builds of the same tag first.
set -uo pipefail
root=$(git rev-parse --show-toplevel)
charts=$root/scripts/helmcharts
tmp=$(mktemp -d)
trap 'rm -rf $tmp' EXIT
fails=0
ok() { echo "PASS $1"; }
ko() { echo "FAIL $1"; fails=$((fails + 1)); }

templater -i $charts/vars.yaml -o $tmp/vars.yaml >/dev/null
ee=(--set global.enterpriseEditionLicense=x --set kafka.enabled=true
  --set vault.enabled=true --set clickhouse.enabled=true)
{
  for c in databases openreplay; do
    helm template $c $charts/$c -f $tmp/vars.yaml
    helm template $c $charts/$c -f $tmp/vars.yaml "${ee[@]}"
  done
  helm template toolings $charts/toolings -f $tmp/vars.yaml
} 2>$tmp/render.err >$tmp/render.yaml || { cat $tmp/render.err; exit 1; }

grep -E '^\s+(- )?image:' $tmp/render.yaml |
  sed -E 's/.*image: *//; s/["'\'']//g; s/ *$//' |
  grep -vE '^$|^public.ecr.aws/p1t3u8a3/|^ghcr.io/kyverno/' |
  sort -u >$tmp/images.txt
echo "generic images:"; sed 's/^/  /' $tmp/images.txt

bad=$(grep -E '(^|/)(hashicorp/vault|amazon/aws-cli)' $tmp/images.txt)
[[ -z $bad ]] && ok "s1 no vault images" || ko "s1 vault images: $(echo $bad)"
bad=$(grep '^\(docker.io/\)\?bitnamilegacy/' $tmp/images.txt)
[[ -z $bad ]] && ok "s2 no bitnamilegacy images" || ko "s2 bitnamilegacy: $(echo $bad)"
bad=$(grep -vE ':[^/]+$' $tmp/images.txt; grep -E ':latest$' $tmp/images.txt)
[[ -z $bad ]] && ok "s3 all tags pinned" || ko "s3 unpinned: $(echo $bad)"
# s4: the migration client, the server and the subchart default use one
# clickhouse version
ch=$( {
  grep -E 'clickhouse/clickhouse-server:' $tmp/images.txt
  helm template ch $charts/databases/charts/clickhouse 2>/dev/null |
    grep -oE 'clickhouse/clickhouse-server:[^"'\'' ]+'
} | sed -E 's/.*://' | sort -u)
[[ $(wc -l <<<"$ch") == 1 ]] && ok "s4 one clickhouse tag ($ch)" ||
  ko "s4 clickhouse tags differ: $(echo $ch)"

if [[ ${1:-} != --static ]]; then
  src=${TRIVY_IMAGE_SRC:-remote}
  while read -r img; do
    out=$tmp/$(tr '/:' '__' <<<"$img").json
    if ! trivy image -q --image-src "$src" --severity CRITICAL \
      --ignore-unfixed --format json -o "$out" "$img" 2>$tmp/trivy.err; then
      ko "v1 $img (scan error: $(tail -1 $tmp/trivy.err))"; continue
    fi
    ids=$(jq -r '[.Results[]?.Vulnerabilities[]? | "\(.PkgName)/\(.VulnerabilityID)"]
      | unique | join(" ")' "$out")
    [[ -z $ids ]] && ok "v1 $img" || ko "v1 $img fixable CRITICAL: $ids"
  done <$tmp/images.txt

  # r1: kubectl images must run the kyverno cleanup jobs: /bin/sh -c with
  # kubectl and wc, runAsNonRoot, readOnlyRootFilesystem
  while read -r img; do
    docker pull -q "$img" >/dev/null 2>&1 || { ko "r1 $img pull failed"; continue; }
    user=$(docker inspect -f '{{.Config.User}}' "$img")
    if ! [[ $user =~ ^[0-9]+$ && $user != 0 ]]; then
      ko "r1 $img user '$user' is not a non-root uid"; continue
    fi
    docker run --rm --read-only --entrypoint /bin/sh "$img" \
      -c 'kubectl version --client && echo x | wc -l' >/dev/null 2>&1 &&
      ok "r1 $img runs cleanup job" || ko "r1 $img cannot run sh/kubectl/wc"
  done < <(grep -E '/kubectl[:@]' $tmp/images.txt)
fi

echo "failures: $fails"
exit $((fails > 0))
