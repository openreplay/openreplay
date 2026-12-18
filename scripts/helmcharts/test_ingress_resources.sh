#!/usr/bin/env bash
# Guards the ingress-nginx CPU request. With 2 CPUs requested, the EE upgrade
# from v1.28.0 failed on a 4-core node: Kafka and the rest already request
# 2050m, the new controller pod stayed Pending (Insufficient cpu), and helm
# --atomic rolled back. The request must stay small; the memory limit stays.
# Run: bash test_ingress_resources.sh   (needs helm and yq on PATH)
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
CHART="${HERE}/openreplay"

fails=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; fails=$((fails + 1)); }

# The chart refuses an untemplated vars.yaml, so fill the randAlphaNum
# placeholders first.
VARS="$(mktemp)"
trap 'rm -f "$VARS"' EXIT
sed -E 's/\{\{ *randAlphaNum[^}]*\}\}/testsecret/g' "${HERE}/vars.yaml" >"$VARS"

res="$(helm template t "$CHART" -f "$VARS" 2>/dev/null |
  yq -o json -I0 'select(.kind == "Deployment" and .metadata.name == "t-ingress-nginx-controller")
    | .spec.template.spec.containers[0].resources')"
[ -n "$res" ] || { echo "FAIL: ingress-nginx controller Deployment not rendered"; exit 1; }

got="$(yq -p json '.requests.cpu' <<<"$res")"
if [ "$got" = "100m" ]; then pass "controller requests cpu 100m"; else
  fail "controller cpu request want '100m' got '$got'"; fi

got="$(yq -p json '.limits.memory' <<<"$res")"
if [ "$got" = "4Gi" ]; then pass "controller memory limit 4Gi"; else
  fail "controller memory limit want '4Gi' got '$got'"; fi

[ "$fails" -eq 0 ] || { echo "$fails failure(s)"; exit 1; }
echo "all passed"
