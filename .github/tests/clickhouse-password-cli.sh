#!/usr/bin/env bash
# Checks the ClickHouse password pre-check of `RELEASE_UPGRADE=1 openreplay -u`
# (OR-4091). OSS never upgrades the databases chart after install, so when the
# password is empty the CLI writes CH_PASSWORD into vars.yaml and patches the
# ClickHouse statefulset env itself. Every other mismatch is left to the
# clickhouse-check migration job.
# kubectl and sudo are stubbed. Needs: yq.
# Usage: bash .github/tests/clickhouse-password-cli.sh
set -uo pipefail
root=$(git rev-parse --show-toplevel)
cli=$root/scripts/helmcharts/openreplay-cli
tmp=$(mktemp -d)
trap 'rm -rf $tmp' EXIT
fails=0
ok() { echo "PASS $1"; }
ko() { echo "FAIL $1"; fails=$((fails + 1)); }

# Pull the functions under test out of the CLI
{
  awk '/^function log\(\)/,/^}/' $cli
  awk '/^function check_clickhouse_password\(\)/,/^}/' $cli
} >$tmp/funcs.sh
grep -q check_clickhouse_password $tmp/funcs.sh || ko "check_clickhouse_password not found in openreplay-cli"

# Stubs: sudo runs the command. kubectl logs its args (and the stdin of
# `set env`), lists $STUB_STS, and fails `set env` / `rollout` on request.
mkdir -p $tmp/bin
printf '#!/usr/bin/env bash\n"$@"\n' >$tmp/bin/sudo
cat >$tmp/bin/kubectl <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$STUB_LOG"
[[ $1 == get ]] && [[ -n $STUB_STS ]] && echo "statefulset.apps/$STUB_STS"
if [[ $1 == set ]]; then
  [[ " $* " == *" -e - "* ]] && cat >>"$STUB_LOG.stdin"
  [[ -n ${STUB_SETENV_FAIL:-} ]] && { echo "error: set env failed" >&2; exit 1; }
fi
[[ $1 == rollout && -n ${STUB_ROLLOUT_FAIL:-} ]] && { echo "error: timed out" >&2; exit 1; }
exit 0
EOF
chmod +x $tmp/bin/*

# run <vars.yaml or ""> <CH_PASSWORD> <sts name or ""> [extra env...] : sets rc, out
# An empty vars.yaml argument reruns on the vars.yaml of the previous run.
run() {
  mkdir -p $tmp/or
  [[ -n $1 ]] && cp "$1" $tmp/or/vars.yaml
  : >$tmp/calls
  : >$tmp/calls.stdin
  out=$(env -i PATH="$tmp/bin:$PATH" STUB_LOG=$tmp/calls STUB_STS="$3" CH_PASSWORD="$2" "${@:4}" \
    OR_DIR=$tmp/or DB_NS=db bash -c "source $tmp/funcs.sh; check_clickhouse_password" 2>&1)
  rc=$?
}
pw() { yq 'explode(.) | .global.clickhouse.password' $tmp/or/vars.yaml; }

# An existing install: vars.yaml with an empty ClickHouse password
yq '.clickhouse.password = ""' $root/scripts/helmcharts/vars.yaml >$tmp/empty.yaml
yq '.clickhouse.password = "already"' $tmp/empty.yaml >$tmp/set.yaml
yq '.clickhouse.existingSecret = "my-ch"' $tmp/empty.yaml >$tmp/secret.yaml

# C1: empty password, no CH_PASSWORD -> hard stop with the rerun command
run $tmp/empty.yaml "" databases-clickhouse
[[ $rc == 100 ]] && ok "C1 empty pw stops (exit 100)" || ko "C1 rc=$rc, want 100 (${out:0:200})"
grep -qF "RELEASE_UPGRADE=1 openreplay -u" <<<"$out" && grep -qF "CH_PASSWORD=" <<<"$out" &&
  ok "C1 message has rerun command" || ko "C1 message: ${out:0:300}"
[[ -z $(pw) ]] && ok "C1 vars.yaml untouched" || ko "C1 vars.yaml changed: $(pw)"
grep -q "set env" $tmp/calls && ko "C1 patched sts: $(cat $tmp/calls)" || ok "C1 no sts patch"

# C2: empty password + CH_PASSWORD -> vars.yaml and sts patched, rollout awaited
run $tmp/empty.yaml s3cret databases-clickhouse
[[ $rc == 0 ]] && ok "C2 continues" || ko "C2 rc=$rc (${out:0:200})"
[[ $(pw) == s3cret ]] && ok "C2 global.clickhouse.password written" || ko "C2 pw=$(pw)"
[[ $(yq '.global.clickhouse | alias' $tmp/or/vars.yaml) == clickhouse ]] && ok "C2 anchor kept" || ko "C2 global.clickhouse alias lost"
grep -E "^set env statefulset.apps/databases-clickhouse " $tmp/calls | grep -q -- "-n db" &&
  grep -qx "CLICKHOUSE_PASSWORD=s3cret" $tmp/calls.stdin && ok "C2 sts env patched" ||
  ko "C2 calls: $(cat $tmp/calls) stdin: $(cat $tmp/calls.stdin)"
# G3: the password goes to kubectl on stdin, never in its args (ps)
grep -qF s3cret $tmp/calls && ko "C2 password in kubectl args: $(grep -F s3cret $tmp/calls)" || ok "C2 password not in kubectl args"
grep -qE "^rollout status statefulset.apps/databases-clickhouse .*-n db" $tmp/calls && ok "C2 rollout awaited" || ko "C2 no rollout status: $(cat $tmp/calls)"
grep -qF s3cret <<<"$out" && ko "C2 password printed: ${out:0:200}" || ok "C2 password not printed"

# C3: password already set -> nothing to do
run $tmp/set.yaml other databases-clickhouse
[[ $rc == 0 && $(pw) == already && ! -s $tmp/calls ]] && ok "C3 set pw: no change" || ko "C3 rc=$rc pw=$(pw) calls=$(cat $tmp/calls)"

# C4: existingSecret -> left to the migration check
run $tmp/secret.yaml "" databases-clickhouse
[[ $rc == 0 && -z $(pw) && ! -s $tmp/calls ]] && ok "C4 existingSecret: skipped" || ko "C4 rc=$rc pw=$(pw) calls=$(cat $tmp/calls)"

# C5: no ClickHouse sts (external) -> vars.yaml written, warn, no patch
run $tmp/empty.yaml s3cret ""
[[ $rc == 0 && $(pw) == s3cret ]] && ok "C5 external: vars.yaml written" || ko "C5 rc=$rc pw=$(pw)"
grep -q "set env" $tmp/calls && ko "C5 patched: $(cat $tmp/calls)" || ok "C5 no patch"
grep -qi "WARN" <<<"$out" && ok "C5 warns" || ko "C5 no warning: ${out:0:200}"

# C8: `kubectl set env` fails -> stop, vars.yaml untouched, no rollout wait.
# A rerun then patches the sts and saves the password.
run $tmp/empty.yaml s3cret databases-clickhouse STUB_SETENV_FAIL=1
[[ $rc != 0 ]] && ok "C8 set env failure stops" || ko "C8 rc=$rc, want non-zero (${out:0:200})"
[[ -z $(pw) ]] && ok "C8 vars.yaml untouched" || ko "C8 vars.yaml written: $(pw)"
grep -q "^rollout status" $tmp/calls && ko "C8 waited for rollout: $(cat $tmp/calls)" || ok "C8 no rollout wait"
run "" s3cret databases-clickhouse
[[ $rc == 0 && $(pw) == s3cret ]] && grep -qx "CLICKHOUSE_PASSWORD=s3cret" $tmp/calls.stdin &&
  ok "C8 rerun patches sts and saves pw" || ko "C8 rerun rc=$rc pw=$(pw) calls=$(cat $tmp/calls)"

# C9: rollout fails -> stop, vars.yaml untouched, so a rerun patches again
run $tmp/empty.yaml s3cret databases-clickhouse STUB_ROLLOUT_FAIL=1
[[ $rc != 0 ]] && ok "C9 rollout failure stops" || ko "C9 rc=$rc, want non-zero (${out:0:200})"
[[ -z $(pw) ]] && ok "C9 vars.yaml untouched" || ko "C9 vars.yaml written: $(pw)"

# C10: `kubectl set env -e -` cuts the value at '#', so a password with '#'
# stops before any change
run $tmp/empty.yaml 'ab#cd' databases-clickhouse
[[ $rc == 100 ]] && ok "C10 '#' in pw stops (exit 100)" || ko "C10 rc=$rc, want 100 (${out:0:200})"
grep -qF "#" <<<"$out" && ok "C10 message names '#'" || ko "C10 message: ${out:0:200}"
[[ -z $(pw) && ! -s $tmp/calls ]] && ok "C10 no change" || ko "C10 pw=$(pw) calls=$(cat $tmp/calls)"

# C6: upgrade() runs the check on release upgrades, before clone_repo
body=$(awk '/^function upgrade\(\)/,/^}/' $cli)
chk=$(grep -n 'RELEASE_UPGRADE -eq 1 ]] && check_clickhouse_password' <<<"$body" | cut -d: -f1)
clone=$(grep -n '^ *clone_repo' <<<"$body" | head -1 | cut -d: -f1)
[[ -n $chk && -n $clone && $chk -lt $clone ]] && ok "C6 called from upgrade() before clone_repo" || ko "C6 check line=$chk clone line=$clone"

# C7: the upgrade merge keeps the existing password instead of templating a
# new one from the new vars.yaml (uses the CLI's own merge command)
merge=$(awk '/^function upgrade\(\)/,/^}/' $cli | grep -m1 'ireduce(.; setpath' | sed 's/^ *//')
mkdir -p $tmp/m && cd $tmp/m
cp $tmp/set.yaml old_vars.yaml
cp $root/scripts/helmcharts/vars.yaml vars.yaml
eval "$merge" && mv new_vars.yaml vars.yaml && templater -i vars.yaml -o vars.yaml >/dev/null
m=$(yq 'explode(.) | .global.clickhouse.password' vars.yaml)
[[ $m == already ]] && ok "C7 upgrade merge keeps existing pw" || ko "C7 pw after merge='$m', want 'already'"
cd - >/dev/null

echo "fails=$fails"
exit $((fails > 0))
