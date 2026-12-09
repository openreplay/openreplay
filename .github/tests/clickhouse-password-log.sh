#!/usr/bin/env bash
# Checks that the db-migration job keeps the ClickHouse password out of its
# logs and out of the clickhouse-client args (OR-4091). Covers the
# clickhouse-check init container and files/clickhouse.sh (set -ex).
# Needs: helm, yq, templater.
# Usage: bash .github/tests/clickhouse-password-log.sh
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
# got, answers the migration marker queries and SELECT version()
mkdir -p $tmp/bin
cat >$tmp/bin/clickhouse-client <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$STUB_LOG"
echo "${CLICKHOUSE_PASSWORD-<unset>}" >>"$STUB_LOG.env"
case "$*" in
  *openreplay_version*) echo v0.0.0 ;;
  *openreplay_migration_state*) echo -1 ;;
  *) echo 26.2.1 ;;
esac
EOF
chmod +x $tmp/bin/clickhouse-client

# run <password> <script> [args]: sets rc, out
run() {
  : >$tmp/calls
  : >$tmp/calls.env
  out=$(env -i PATH="$tmp/bin:$PATH" STUB_LOG=$tmp/calls \
    CH_HOST=ch CH_PORT=9000 CH_USERNAME=default CH_PASSWORD="$1" CH_USE_TLS=false \
    bash "${@:2}" 2>&1)
  rc=$?
}

# L1: clickhouse-check with a password
run s3cret $tmp/check.sh
[[ $rc == 0 ]] && ok "L1 check passes" || ko "L1 rc=$rc (${out:0:200})"
grep -qF s3cret <<<"$out" && ko "L1 password in log: ${out:0:200}" || ok "L1 password not in log"
grep -qF s3cret $tmp/calls && ko "L1 password in client args: $(cat $tmp/calls)" || ok "L1 password not in client args"
[[ $(sort -u $tmp/calls.env) == s3cret ]] && ok "L1 client gets the password" || ko "L1 client env: $(cat $tmp/calls.env)"

# L2: clickhouse-check with no password still passes (v1.28 allows it)
run "" $tmp/check.sh
[[ $rc == 0 ]] && ok "L2 empty password passes" || ko "L2 rc=$rc (${out:0:200})"

# L3: clickhouse.sh runs with set -ex
run s3cret $charts/openreplay/files/clickhouse.sh migrate 1.28.0
[[ $rc == 0 && -s $tmp/calls ]] && ok "L3 clickhouse.sh runs" || ko "L3 rc=$rc (${out:0:300})"
grep -qF s3cret <<<"$out" && ko "L3 password in trace: $(grep -F s3cret <<<"$out" | head -2)" || ok "L3 password not in trace"
grep -qF s3cret $tmp/calls && ko "L3 password in client args" || ok "L3 password not in client args"
[[ $(sort -u $tmp/calls.env) == s3cret ]] && ok "L3 client gets the password" || ko "L3 client env: $(sort -u $tmp/calls.env)"

# L4: clickhouse.sh with no password still runs
run "" $charts/openreplay/files/clickhouse.sh migrate 1.28.0
[[ $rc == 0 ]] && ok "L4 empty password runs" || ko "L4 rc=$rc (${out:0:300})"

echo "fails=$fails"
exit $((fails > 0))
