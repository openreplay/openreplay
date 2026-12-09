#!/usr/bin/env bash
# Checks that an empty ClickHouse password stops the install/upgrade (OR-4091).
# The clickhouse-check init container of the db-migration job (pre-upgrade
# hook) must exit 100 before it talks to ClickHouse when CH_PASSWORD is empty.
# Needs: helm, yq, templater.
# Usage: bash .github/tests/clickhouse-password.sh
set -uo pipefail
root=$(git rev-parse --show-toplevel)
charts=$root/scripts/helmcharts
tmp=$(mktemp -d)
trap 'rm -rf $tmp' EXIT
fails=0
ok() { echo "PASS $1"; }
ko() { echo "FAIL $1"; fails=$((fails + 1)); }

templater -i $charts/vars.yaml -o $tmp/vars.yaml >/dev/null
helm template openreplay $charts/openreplay -f $tmp/vars.yaml --show-only templates/job.yaml |
  yq 'select(.kind=="Job") | .spec.template.spec.initContainers[] | select(.name=="clickhouse-check") | .args[0]' \
    >$tmp/check.sh
[[ -s $tmp/check.sh ]] || { ko "clickhouse-check script not found in job.yaml"; exit 1; }

# Stub clickhouse-client: logs its args and the CLICKHOUSE_PASSWORD env it
# got, answers the migration marker queries, and SELECT version() with
# $STUB_VERSION
mkdir -p $tmp/bin
cat >$tmp/bin/clickhouse-client <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$STUB_LOG"
echo "${CLICKHOUSE_PASSWORD-<unset>}" >>"$STUB_LOG.env"
[[ -n ${STUB_FAIL:-} ]] && { echo "Code: 516. DB::Exception: default: Authentication failed. (AUTHENTICATION_FAILED)" >&2; exit 4; }
case "$*" in
  *openreplay_version*) echo v0.0.0 ;;
  *openreplay_migration_state*) echo -1 ;;
  *) echo "$STUB_VERSION" ;;
esac
EOF
chmod +x $tmp/bin/clickhouse-client

# run_check <password> <server version>: sets rc, out
run_check() {
  : >$tmp/calls
  : >$tmp/calls.env
  out=$(env -i PATH="$tmp/bin:$PATH" STUB_LOG=$tmp/calls STUB_VERSION="$2" STUB_FAIL="${3:-}" \
    CH_HOST=ch CH_PORT=9000 CH_USERNAME=default CH_PASSWORD="$1" CH_USE_TLS=false \
    bash $tmp/check.sh 2>&1)
  rc=$?
}

# J1: empty password stops with exit 100, before any ClickHouse call
run_check "" 26.2.1
[[ $rc == 100 ]] && ok "J1 empty password exits 100" || ko "J1 empty password: rc=$rc, want 100 (${out:0:200})"
grep -qF "ClickHouse password is empty" <<<"$out" && ok "J1 empty password message" || ko "J1 message missing (${out:0:200})"
[[ ! -s $tmp/calls ]] && ok "J1 no ClickHouse call" || ko "J1 called clickhouse-client: $(cat $tmp/calls)"

# J2: password set, supported version passes and uses the password
run_check s3cret 26.2.1
[[ $rc == 0 ]] && ok "J2 password set passes" || ko "J2 password set: rc=$rc (${out:0:200})"
# The client reads the password from CLICKHOUSE_PASSWORD, so it never shows
# in its args (ps) or in a shell trace
[[ $(sort -u $tmp/calls.env) == s3cret ]] && ok "J2 password passed in CLICKHOUSE_PASSWORD" || ko "J2 client env: $(cat $tmp/calls.env)"
grep -qF s3cret $tmp/calls && ko "J2 password in client args: $(cat $tmp/calls)" || ok "J2 password not in client args"
# J4: the password never reaches the pod logs
grep -qF s3cret <<<"$out" && ko "J4 password printed in logs: ${out:0:200}" || ok "J4 password not in logs"

# J3: version check still exits 101
run_check s3cret 25.8.1
[[ $rc == 101 ]] && ok "J3 old version exits 101" || ko "J3 old version: rc=$rc, want 101"

# J5: wrong password (client fails) exits 102 with a connect/auth message,
# not the misleading version error
run_check wrong 26.2.1 fail
[[ $rc == 102 ]] && ok "J5 auth failure exits 102" || ko "J5 auth failure: rc=$rc, want 102 (${out:0:200})"
grep -qF "Cannot connect or authenticate to ClickHouse" <<<"$out" && ok "J5 auth message" || ko "J5 message: ${out:0:300}"
grep -qF "not within" <<<"$out" && ko "J5 printed version error" || ok "J5 no version error"

# J6: the clickhouse migration container runs files/clickhouse.sh with
# `set -ex`. The trace must not show the password, and the client must still
# get it.
: >$tmp/calls
: >$tmp/calls.env
out=$(env -i PATH="$tmp/bin:$PATH" STUB_LOG=$tmp/calls STUB_VERSION=26.2.1 \
  CH_HOST=ch CH_PORT=9000 CH_USERNAME=default CH_PASSWORD=s3cret CH_USE_TLS=false \
  bash $charts/openreplay/files/clickhouse.sh migrate 1.28.0 2>&1)
rc=$?
[[ $rc == 0 ]] && ok "J6 clickhouse.sh migrate runs" || ko "J6 rc=$rc (${out:0:300})"
[[ -s $tmp/calls ]] && ok "J6 clickhouse.sh called the client" || ko "J6 no client call (${out:0:300})"
grep -qF s3cret <<<"$out" && ko "J6 password in clickhouse.sh trace: $(grep -F s3cret <<<"$out" | head -2)" || ok "J6 password not in clickhouse.sh trace"
grep -qF s3cret $tmp/calls && ko "J6 password in client args" || ok "J6 password not in client args"
[[ $(sort -u $tmp/calls.env) == s3cret ]] && ok "J6 client gets the password" || ko "J6 client env: $(sort -u $tmp/calls.env)"

# N1: a fresh install gets a generated ClickHouse password from templater,
# shared by the databases and openreplay charts
for i in 1 2; do templater -i $charts/vars.yaml -o $tmp/fresh$i.yaml >/dev/null; done
p1=$(yq 'explode(.) | .clickhouse.password' $tmp/fresh1.yaml)
p2=$(yq 'explode(.) | .clickhouse.password' $tmp/fresh2.yaml)
g1=$(yq 'explode(.) | .global.clickhouse.password' $tmp/fresh1.yaml)
[[ ${#p1} -ge 20 ]] && ok "N1 fresh install pw generated" || ko "N1 fresh install pw='$p1'"
[[ $p1 != "$p2" ]] && ok "N1 pw differs per install" || ko "N1 same pw on two installs: '$p1'"
[[ $p1 == "$g1" ]] && ok "N1 global.clickhouse uses the same pw" || ko "N1 global='$g1' local='$p1'"

echo "fails=$fails"
exit $((fails > 0))
