#!/usr/bin/env bash
# Guards OR-4202: the CLI gives short JWT and SCIM keys new values, and helm
# then changes only the content of or-secrets. The pods read the keys with
# secretKeyRef, so without a change of the pod template they keep the old
# values, and old and new pods reject the tokens of each other. Each
# Deployment that reads these keys must have a checksum/app-secrets pod
# annotation that changes when a key changes. Model: specs/JwtSecretUpgrade.tla
# (BugNoRestart.cfg).
# Run: bash test_secret_checksum.sh   (needs helm and yq on PATH)
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
CHART="${HERE}/openreplay"

fails=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; fails=$((fails + 1)); }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
VARS="$WORK/vars.yaml"
# The chart refuses an untemplated vars.yaml, so fill the placeholders first.
sed -E 's/\{\{ *randAlphaNum[^}]*\}\}/testsecret/g' "${HERE}/vars.yaml" >"$VARS"

CONSUMERS="api-openreplay assist-openreplay chalice-openreplay http-openreplay spot-openreplay"
KEYS="assistKey assistJWTSecret jwtSecret jwtSpotSecret tokenSecret jwtRefreshSecret jwtSpotRefreshSecret jwtMcpSecret scimAccessSecretKey scimRefreshSecretKey"
L128="$(printf 'a%.0s' $(seq 128))"

# sums <helm args...>: one line "<deployment> <checksum>" for each consumer.
# A failed render gives "render failed" and rc 1, so no case can pass on it.
sums() {
  local out
  if ! out="$(helm template t "$CHART" -f "$VARS" "$@" 2>/dev/null)"; then
    echo "render failed"
    return 1
  fi
  yq -N 'select(.kind == "Deployment")
      | .metadata.name + " " + (.spec.template.metadata.annotations["checksum/app-secrets"] // "none")' <<<"$out" |
    grep -E "^($(tr ' ' '|' <<<"$CONSUMERS")) " | sort
}

base="$(sums)"
# A: each consumer has the annotation.
n=$(grep -cvE ' none$' <<<"$base")
[[ $n == 5 ]] && pass "5 consumers have checksum/app-secrets" ||
  fail "5 consumers have checksum/app-secrets ($n): $base"

# B: the same values give the same checksum.
[[ "$(sums)" == "$base" ]] && pass "same values: same checksum" || fail "same values: same checksum"

# C: a new value of each key changes the checksum of all 5 consumers.
for key in $KEYS; do
  new="$(sums --set "global.${key}=${L128}")"
  rc=$?
  n=$(grep -cvE ' none$' <<<"$new")
  same=$(comm -12 <(echo "$base") <(echo "$new") | wc -l)
  [[ $rc == 0 && $n == 5 && $same == 0 ]] && pass "new ${key}: all 5 checksums change" ||
    fail "new ${key}: all 5 checksums change (rc $rc, $n checksums, $same stay)"
done

# D: a change that is not a secret does not restart the pods.
[[ "$(sums --set chalice.env.EXAMPLE=1)" == "$base" ]] &&
  pass "no secret change: same checksum" || fail "no secret change: same checksum"

# E: the annotation is a hash, not a secret value.
grep -q testsecret <<<"$base" && fail "no secret value in the annotation" ||
  pass "no secret value in the annotation"

# F: podAnnotations of the user stay.
ann="$(helm template t "$CHART" -f "$VARS" --set chalice.podAnnotations.example=yes 2>/dev/null |
  yq -N 'select(.kind == "Deployment" and .metadata.name == "chalice-openreplay")
    | .spec.template.metadata.annotations | (.example // "") + " " + (has("checksum/app-secrets") | tostring)')"
[[ $ann == "yes true" ]] && pass "podAnnotations stay next to the checksum" ||
  fail "podAnnotations stay next to the checksum ($ann)"

# G: with existingSecret helm cannot see the values, so there is no checksum.
ext="$(sums --set global.orAppSecrets.existingSecret=my-secret)"
n=$(grep -cE ' none$' <<<"$ext")
[[ $n == 5 ]] && pass "existingSecret: no checksum" || fail "existingSecret: no checksum ($n none)"

if [ "$fails" -ne 0 ]; then echo "FAILED ($fails)"; exit 1; fi
echo "ALL PASS"
