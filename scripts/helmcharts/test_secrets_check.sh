#!/usr/bin/env bash
# Guards OR-4202: chalice v2.0.0 wants JWT and SCIM secrets of 30 or more
# characters and crashes when a JWT secret is missing. The CLI fixes
# vars.yaml, but not a user Secret (global.orAppSecrets.existingSecret), and
# plain helm or argo users never run the CLI. The secrets-check init
# container of the migration Job reads the Secret that chalice reads and
# stops the upgrade on a missing or short key. Model:
# specs/CheckJwtSecrets.tla.
# Run: bash test_secrets_check.sh   (needs helm and yq on PATH)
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

# env name -> Secret key, as chalice reads them
declare -A KEYS=(
  [ASSIST_JWT_SECRET]=assist-jwt-secret
  [JWT_SECRET]=jwt-secret
  [JWT_SPOT_SECRET]=jwt-spot-secret
  [JWT_REFRESH_SECRET]=jwt-refresh-secret
  [JWT_SPOT_REFRESH_SECRET]=jwt-spot-refresh-secret
  [JWT_MCP_SECRET]=jwt-mcp-secret
  [SCIM_ACCESS_SECRET_KEY]=scim-access-secret-key
  [SCIM_REFRESH_SECRET_KEY]=scim-refresh-secret-key
)
JWT_ENVS="ASSIST_JWT_SECRET JWT_SECRET JWT_SPOT_SECRET JWT_REFRESH_SECRET JWT_SPOT_REFRESH_SECRET JWT_MCP_SECRET"

# check_container <helm args...>: the container of the secrets-check Job as JSON
check_container() {
  helm template t "$CHART" -f "$VARS" "$@" 2>/dev/null |
    yq -o json -I0 'select(.kind == "Job" and .metadata.name == "secrets-check")
      | .spec.template.spec.containers[] | select(.name == "secrets-check")'
}

# refs_ok <container json> <secret name>: each env reads <secret name>,
# the correct key, and is optional
refs_ok() {
  local c=$1 secret=$2 env ref
  for env in "${!KEYS[@]}"; do
    ref="$(yq -p json -o json -I0 ".env[] | select(.name == \"$env\") | .valueFrom.secretKeyRef" <<<"$c")"
    [[ "$(yq -p json '.name' <<<"$ref")" == "$secret" ]] || return 1
    [[ "$(yq -p json '.key' <<<"$ref")" == "${KEYS[$env]}" ]] || return 1
    [[ "$(yq -p json '.optional' <<<"$ref")" == true ]] || return 1
  done
}

# A: rendered, reads or-secrets, each key optional.
c="$(check_container)"
if [[ -z $c ]]; then
  fail "secrets-check is its own Job"
  echo "FAILED ($fails)"
  exit 1
fi
pass "secrets-check is its own Job"
refs_ok "$c" or-secrets && pass "reads or-secrets, each key optional" ||
  fail "reads or-secrets, each key optional"

# B: with existingSecret it reads the user Secret.
c2="$(check_container --set global.orAppSecrets.existingSecret=my-secret)"
refs_ok "$c2" my-secret && pass "existingSecret: reads the user Secret" ||
  fail "existingSecret: reads the user Secret"

# The script of the container, run here with bash.
script="$(yq -p json '.args[0]' <<<"$c")"
L128="$(printf 'a%.0s' $(seq 128))"
S20="$(printf 'b%.0s' $(seq 20))"
S29="$(printf 'c%.0s' $(seq 29))"
L30="$(printf 'd%.0s' $(seq 30))"

# run <VAR=value ...>: JWT keys default to 128 chars, SCIM keys unset
run() {
  local env=() e
  for e in $JWT_ENVS; do env+=("$e=$L128"); done
  env -i PATH="$PATH" "${env[@]}" "$@" bash -c "$script" >"$WORK/out" 2>&1
}

run && pass "good keys: exit 0" || fail "good keys: exit 0 ($(cat "$WORK/out"))"

run JWT_SECRET="$S20"
rc=$?
[[ $rc -ne 0 ]] && grep -q '^\[error\].*jwt-secret' "$WORK/out" &&
  pass "short JWT key: stop, name the key" || fail "short JWT key: stop, name the key (rc $rc)"
grep -qF "$S20" "$WORK/out" && fail "no secret value in the output" || pass "no secret value in the output"

run JWT_MCP_SECRET=
rc=$?
[[ $rc -ne 0 ]] && grep -q '^\[error\].*jwt-mcp-secret' "$WORK/out" &&
  pass "missing JWT key: stop, name the key" || fail "missing JWT key: stop, name the key (rc $rc)"

run JWT_SECRET="$S29" JWT_SPOT_SECRET="$S20"
rc=$?
[[ $rc -ne 0 ]] && grep -q 'jwt-secret' "$WORK/out" && grep -q 'jwt-spot-secret' "$WORK/out" &&
  pass "names all bad keys" || fail "names all bad keys (rc $rc)"

run JWT_SECRET="$L30" && pass "30 chars is enough" || fail "30 chars is enough"

run SCIM_ACCESS_SECRET_KEY="$L128" && pass "SCIM key unset or long: exit 0" ||
  fail "SCIM key unset or long: exit 0"

run SCIM_REFRESH_SECRET_KEY="$S20"
rc=$?
[[ $rc -ne 0 ]] && grep -q '^\[error\].*scim-refresh-secret-key' "$WORK/out" &&
  pass "short SCIM key: stop, name the key" || fail "short SCIM key: stop, name the key (rc $rc)"

# D: the check runs on each helm upgrade, also when the migration does not.
# (The local chart has no appVersion, so skipMigration is the case to render.)
names="$(helm template t "$CHART" -f "$VARS" --set skipMigration=true 2>/dev/null |
  yq 'select(.kind == "Job") | .metadata.name')"
! grep -qx databases-migrate <<<"$names" && grep -qx secrets-check <<<"$names" &&
  pass "skipMigration: no migration, the check still runs" ||
  fail "skipMigration: no migration, the check still runs ($names)"

# E: the check is a pre-install and pre-upgrade hook. Helm runs hooks by
# weight, then by name. It must run after or-secrets and before the migration.
helm template t "$CHART" -f "$VARS" 2>/dev/null |
  yq -r 'select(.metadata.annotations."helm.sh/hook" != null)
    | .metadata.annotations."helm.sh/hook-weight" + " " + .metadata.name' |
  LC_ALL=C sort -k1,1n -k2,2 -s >"$WORK/hooks"
pos() { grep -n " $1\$" "$WORK/hooks" | head -1 | cut -d: -f1; }
ps=$(pos or-secrets) pc=$(pos secrets-check) pm=$(pos databases-migrate)
[[ -n $ps && -n $pc && -n $pm && $ps -lt $pc && $pc -lt $pm ]] &&
  pass "hook order: or-secrets, secrets-check, databases-migrate" ||
  fail "hook order: or-secrets, secrets-check, databases-migrate ($(tr '\n' ',' <"$WORK/hooks"))"
hooks="$(helm template t "$CHART" -f "$VARS" 2>/dev/null |
  yq 'select(.kind == "Job" and .metadata.name == "secrets-check") | .metadata.annotations."helm.sh/hook"')"
[[ "$hooks" == *pre-install* && "$hooks" == *pre-upgrade* ]] &&
  pass "pre-install and pre-upgrade hook" || fail "pre-install and pre-upgrade hook ($hooks)"

# F: one check only: the migration Job has no copy of it.
init="$(helm template t "$CHART" -f "$VARS" 2>/dev/null |
  yq 'select(.kind == "Job" and .metadata.name == "databases-migrate")
    | .spec.template.spec.initContainers[].name')"
[[ -n $init ]] && ! grep -qx secrets-check <<<"$init" &&
  pass "databases-migrate has no secrets-check" ||
  fail "databases-migrate has no secrets-check ($init)"

# G: the Job has the pod annotations of the migration Job. The default
# linkerd.io/inject: disabled stops a proxy that never exits and keeps the
# Job open until its deadline (Greptile G3).
pod_ann() { # pod_ann <job> <helm args...>
  local job=$1
  shift
  helm template t "$CHART" -f "$VARS" "$@" 2>/dev/null |
    yq -o json -I0 "select(.kind == \"Job\" and .metadata.name == \"$job\") | .spec.template.metadata.annotations // {}"
}
[[ "$(pod_ann secrets-check | yq -p json '."linkerd.io/inject"')" == disabled ]] &&
  pass "Job pod: linkerd.io/inject disabled" || fail "Job pod: linkerd.io/inject disabled"
set_ann=(--set migrationJob.podAnnotations.example=yes)
[[ "$(pod_ann secrets-check "${set_ann[@]}")" == "$(pod_ann databases-migrate "${set_ann[@]}")" ]] &&
  pass "Job pod: same annotations as databases-migrate" ||
  fail "Job pod: same annotations as databases-migrate"

# C: a new install that sets the SCIM keys from the vars.yaml comment passes.
bad="$(grep -E '^\s*#?\s*scim(Access|Refresh)SecretKey:' "${HERE}/vars.yaml" |
  grep -vE 'randAlphaNum (3[0-9]|[4-9][0-9]|[1-9][0-9]{2,}) *\}\}')"
[[ -z $bad ]] && pass "vars.yaml SCIM defaults have 30+ chars" ||
  fail "vars.yaml SCIM defaults have 30+ chars: $bad"

if [ "$fails" -ne 0 ]; then echo "FAILED ($fails)"; exit 1; fi
echo "ALL PASS"
