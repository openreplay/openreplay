#!/usr/bin/env bash
# Guards OR-4202: an upgrade from v1.28.0 keeps the 20-char JWT secrets of
# the install, and the secrets-check hook of v2.0.0 then fails the upgrade.
# check_jwt_secrets must give each short key a new 128-char value in
# $OR_DIR/vars.yaml before helm, and change nothing else.
# Model: specs/CheckJwtSecrets.tla.
# Run: bash test_jwt_secrets.sh   (needs yq and openssl on PATH)
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
CLI="${HERE}/openreplay-cli"

# Load only the function out of the CLI without executing the whole script.
eval "$(awk '/^function check_jwt_secrets\(\)/,/^}/' "$CLI")"
if ! declare -F check_jwt_secrets >/dev/null; then
  echo "FAIL: check_jwt_secrets not defined in ${CLI}"
  exit 1
fi

fails=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; fails=$((fails + 1)); }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export OR_DIR="$WORK/or"
VARS="$OR_DIR/vars.yaml"

# The CLI writes $OR_DIR with sudo. log err exits, as in the CLI.
# shellcheck disable=SC2034 # used by the eval'd function
GREEN='' YELLOW='' RED='' BWHITE='' NC=''
# shellcheck disable=SC2034,SC2016 # used by the eval'd function; literal regex
APP_NS=$(sed -n 's/^APP_NS="\${APP_NS:-\(.*\)}"$/\1/p' "$CLI") # the CLI default
sudo() { echo "WRITE $*" >&2; "$@"; }
log() {
  local level=$1
  shift
  echo "[$level] $*"
  [[ $level == err ]] && exit 1
  return 0
}

S20=aaaaaaaaaaaaaaaaaaaa                       # 20 chars, v1.28.0 install
S29=bbbbbbbbbbbbbbbbbbbbbbbbbbbbb              # 29 chars
L30=cccccccccccccccccccccccccccccc             # 30 chars, the minimum
L40=dddddddddddddddddddddddddddddddddddddddd   # 40 chars
JWT_KEYS="assistJWTSecret jwtSecret jwtSpotSecret jwtRefreshSecret jwtSpotRefreshSecret jwtMcpSecret"

# setup <global block> : writes vars.yaml with an anchor and a comment
setup() {
  rm -rf "$OR_DIR"
  mkdir -p "$OR_DIR"
  {
    echo "# keep this comment"
    echo "postgresql: &postgres"
    echo "  postgresqlPassword: pgpass"
    echo "global:"
    echo "  postgresql: *postgres"
    printf '%s\n' "$1"
  } >"$VARS"
  cp "$VARS" "$WORK/before.yaml"
}

# run_check : runs the function in a subshell, output in $WORK/out
run_check() {
  (check_jwt_secrets) >"$WORK/out" 2>&1
  echo $? >"$WORK/rc"
}

get() { yq ".global.$1" "$VARS"; }
has() { [[ "$(yq ".global | has(\"$1\")" "$VARS")" == true ]]; }
is_new() { [[ "$1" =~ ^[0-9a-f]{128}$ ]]; }
unchanged() { cmp -s "$VARS" "$WORK/before.yaml"; }

all_jwt() { # all_jwt <value>
  local k
  for k in $JWT_KEYS; do echo "  $k: \"$1\""; done
}

# A: v1.28.0 install, all 6 JWT keys have 20 chars.
setup "$(all_jwt "$S20")
  assistKey: \"$S20\"
  tokenSecret: \"$S20\""
run_check
ok=1
for k in $JWT_KEYS; do is_new "$(get "$k")" || ok=0; done
[[ $ok == 1 && "$(cat "$WORK/rc")" == 0 ]] && pass "short JWT keys get new 128-char values" ||
  fail "short JWT keys get new 128-char values (rc $(cat "$WORK/rc"))"
n=$(for k in $JWT_KEYS; do get "$k"; done | sort -u | wc -l)
[[ $n == 6 ]] && pass "each key gets its own value" || fail "each key gets its own value ($n distinct)"
[[ "$(get assistKey)" == "$S20" && "$(get tokenSecret)" == "$S20" ]] &&
  pass "assistKey and tokenSecret do not change" || fail "assistKey and tokenSecret do not change"
grep -q "keep this comment" "$VARS" && grep -q "&postgres" "$VARS" &&
  pass "comments and anchors stay" || fail "comments and anchors stay"
leak=0
for k in $JWT_KEYS; do grep -qF "$(get "$k")" "$WORK/out" && leak=1; done
grep -qF "$S20" "$WORK/out" && leak=1
[[ $leak == 0 ]] && pass "no secret value in the output" || fail "no secret value in the output"

# B: a rerun changes nothing (users log out one time only).
cp "$VARS" "$WORK/before.yaml"
run_check
unchanged && pass "a rerun changes nothing" || fail "a rerun changes nothing"

# C: long keys stay byte-for-byte; the file is not written.
setup "$(all_jwt "$L40")"
run_check
unchanged && ! grep -q "^WRITE" "$WORK/out" && pass "long keys: no write" || fail "long keys: no write"

# D: 29 chars is short, 30 chars is long; only the short key changes.
setup "  assistJWTSecret: \"$L30\"
  jwtSecret: \"$S29\"
  jwtSpotSecret: \"$L40\"
  jwtRefreshSecret: \"$L40\"
  jwtSpotRefreshSecret: \"$L40\"
  jwtMcpSecret: \"$L40\""
run_check
is_new "$(get jwtSecret)" && [[ "$(get assistJWTSecret)" == "$L30" && "$(get jwtSpotSecret)" == "$L40" ]] &&
  pass "29 chars rotates, 30 chars stays" || fail "29 chars rotates, 30 chars stays"

# E: a key that is not set stays not set; an empty SCIM key stays empty.
setup "  assistJWTSecret: \"$L40\"
  jwtSecret: \"$L40\"
  jwtSpotSecret: \"$L40\"
  jwtRefreshSecret: \"$L40\"
  jwtSpotRefreshSecret: \"$L40\"
  scimRefreshSecretKey: \"\""
run_check
! has jwtMcpSecret && ! has scimAccessSecretKey && [[ "$(get scimRefreshSecretKey)" == "" ]] &&
  pass "unset keys stay unset" || fail "unset keys stay unset"

# F: a short SCIM key rotates; the SCIM warning comes before the write.
setup "$(all_jwt "$L40")
  scimAccessSecretKey: \"$S20\"
  scimRefreshSecretKey: \"$L40\""
run_check
is_new "$(get scimAccessSecretKey)" && [[ "$(get scimRefreshSecretKey)" == "$L40" ]] &&
  pass "short SCIM key rotates" || fail "short SCIM key rotates"
warn_line=$(grep -n '^\[warn\].*SCIM' "$WORK/out" | head -1 | cut -d: -f1)
write_line=$(grep -n '^WRITE' "$WORK/out" | head -1 | cut -d: -f1)
[[ -n $warn_line && -n $write_line && $warn_line -lt $write_line ]] &&
  pass "SCIM warning before the write" || fail "SCIM warning before the write"
grep -qF "$(get scimAccessSecretKey)" "$WORK/out" && fail "no SCIM value in the output" ||
  pass "no SCIM value in the output"

# G: no SCIM warning when no SCIM key changes.
setup "$(all_jwt "$S20")"
run_check
grep -q 'SCIM' "$WORK/out" && fail "no SCIM warning without a SCIM change" ||
  pass "no SCIM warning without a SCIM change"

# H: existingSecret: no write, no stop, a warning; the hook checks the Secret.
setup "$(all_jwt "$S20")
  orAppSecrets:
    existingSecret: my-secret"
run_check
unchanged && [[ "$(cat "$WORK/rc")" == 0 ]] && grep -q '^\[warn\].*my-secret' "$WORK/out" &&
  pass "existingSecret: warn, no write, no stop" || fail "existingSecret: warn, no write, no stop"

# H2: pods read the keys only at start, and helm cannot see a user Secret.
# So the warning must give the command that restarts the 5 consumers.
RESTART="rollout restart deploy -l 'app.kubernetes.io/name in (api,assist,chalice,http,spot)'"
grep -qF "kubectl -n app $RESTART" "$WORK/out" &&
  pass "existingSecret: warning gives the restart command" ||
  fail "existingSecret: warning gives the restart command"
(APP_NS=ops-app check_jwt_secrets) >"$WORK/out" 2>&1
grep -qF "kubectl -n ops-app $RESTART" "$WORK/out" &&
  pass "existingSecret: restart command uses APP_NS" ||
  fail "existingSecret: restart command uses APP_NS"

# H3: each chart takes its name label from nameOverride, so the selector
# must use the override when vars.yaml has one.
setup "$(all_jwt "$S20")
  orAppSecrets:
    existingSecret: my-secret
api:
  nameOverride: custom-api
spot:
  nameOverride: my-spot"
run_check
grep -qF "kubectl -n app rollout restart deploy -l 'app.kubernetes.io/name in (custom-api,assist,chalice,http,my-spot)'" "$WORK/out" &&
  pass "existingSecret: restart command uses nameOverride" ||
  fail "existingSecret: restart command uses nameOverride"

# I: upgrade() calls it right after check_clickhouse_password.
grep -A1 'RELEASE_UPGRADE -eq 1 ]] && check_clickhouse_password$' "$CLI" |
  grep -q 'RELEASE_UPGRADE -eq 1 ]] && check_jwt_secrets$' &&
  pass "upgrade() calls check_jwt_secrets" || fail "upgrade() calls check_jwt_secrets"

# J: reload() (-R and -e) sets skipMigration, so the hook does not run.
# It must fix vars.yaml before it copies the file for helm.
reload_body="$(awk '/^function reload\(\)/,/^}/' "$CLI")"
chk=$(grep -n '^ *check_jwt_secrets$' <<<"$reload_body" | head -1 | cut -d: -f1)
cpl=$(grep -n 'cp -f \$OR_DIR/vars.yaml' <<<"$reload_body" | head -1 | cut -d: -f1)
[[ -n $chk && -n $cpl && $chk -lt $cpl ]] &&
  pass "reload() calls check_jwt_secrets before the copy" ||
  fail "reload() calls check_jwt_secrets before the copy"

# K and M: a failed write must not replace vars.yaml (Greptile G1). The
# fake yq breaks only the write; reads use the real yq.
leftover() { find "$OR_DIR" -type f ! -name vars.yaml | grep -q .; }
broken_write() { # broken_write <rc> <output>
  setup "$(all_jwt "$S20")"
  # shellcheck disable=SC2317 # called by the eval'd function
  yq() {
    if [[ $* == *strenv* ]]; then printf '%s' "$BROKEN_OUT"; return "$BROKEN_RC"; fi
    command yq "$@"
  }
  BROKEN_RC=$1 BROKEN_OUT=$2 run_check
  unset -f yq
}
broken_write 1 "postgresql: &postgres"
unchanged && [[ "$(cat "$WORK/rc")" != 0 ]] && grep -q '^\[err\]' "$WORK/out" && ! leftover &&
  pass "yq fails: vars.yaml stays, stop" || fail "yq fails: vars.yaml stays, stop (rc $(cat "$WORK/rc"))"
broken_write 0 ""
unchanged && [[ "$(cat "$WORK/rc")" != 0 ]] && grep -q '^\[err\]' "$WORK/out" && ! leftover &&
  pass "yq gives no output: vars.yaml stays, stop" ||
  fail "yq gives no output: vars.yaml stays, stop (rc $(cat "$WORK/rc"))"

# L: the new file replaces vars.yaml with a rename in the same folder, so a
# stop or a full disk cannot leave half a file.
setup "$(all_jwt "$S20")"
chmod 640 "$VARS"
run_check
grep -qE "^WRITE mv [^ ]*$OR_DIR/[^ ]+ $VARS$" "$WORK/out" && ! grep -q '^WRITE cp' "$WORK/out" &&
  pass "write is a rename in the same folder" || fail "write is a rename in the same folder"
! leftover && pass "no temp file stays" || fail "no temp file stays"

# N: the file mode stays.
[[ "$(stat -c %a "$VARS")" == 640 ]] && pass "file mode stays" ||
  fail "file mode stays ($(stat -c %a "$VARS"))"

if [ "$fails" -ne 0 ]; then echo "FAILED ($fails)"; exit 1; fi
echo "ALL PASS"
