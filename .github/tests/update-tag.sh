#!/usr/bin/env bash
# Checks update-tag.yaml against the design in .github/specs/update-tag:
# push trigger, one run at a time, tag the tip of main with a lease, and
# publish charts as a job of the same run. Steps run with git stubbed.
# Needs: yq, docker (for actionlint).
# Usage: bash .github/tests/update-tag.sh
set -uo pipefail
root=$(git rev-parse --show-toplevel)
wf=$root/.github/workflows
f=$wf/update-tag.yaml
tmp=$(mktemp -d)
trap 'rm -rf $tmp' EXIT
fails=0
ok() { echo "PASS $1"; }
ko() { echo "FAIL $1"; fails=$((fails + 1)); }
is() { # <yq expr> <expected> <name>
  local got
  got=$(yq "$1" "$f" 2>&1)
  [[ $got == "$2" ]] && ok "$3" || ko "$3 (got '$got', want '$2')"
}

# u1: every push to main moves the tag, also from forks (push runs get
# secrets). No paths filter: the tag must move on code changes too.
is '.on | keys | join(",")' push "u1/push only"
is '.on.push.branches | join(",")' main "u1/branch main"
is '.on.push.paths' null "u1/no paths filter"
is '.jobs.tag.if' null "u1/no job if"

# u2: one run at a time, a pending run waits and is never cancelled mid-way
is '.concurrency.cancel-in-progress' false "u2/no cancel in progress"
[[ -n $(yq '.concurrency.group // ""' $f) ]] && ok "u2/concurrency group" || ko "u2/no concurrency group"

# u3: the tag step, with git stubbed
cat >$tmp/stubs.sh <<'EOF'
git() {
  echo "git $*" >>$CALLS
  case "$*" in
    rev-parse*origin/main*) echo $NEW ;;
    rev-parse*refs/tags/*) echo $OLD ;;
    push*) [[ -z ${PUSH_FAIL:-} ]] ;;
  esac
}
EOF
step=$(yq '.jobs.tag.steps[] | select(.id == "move") | .run' $f)
run_step() { # env: NEW OLD [PUSH_FAIL]
  : >$tmp/calls; : >$tmp/output
  { cat $tmp/stubs.sh; echo "$step"; } >$tmp/step.sh
  CALLS=$tmp/calls GITHUB_OUTPUT=$tmp/output LATEST_TAG=v2.0.0 bash -e $tmp/step.sh >/dev/null 2>$tmp/err
}
lease='git push --force-with-lease=refs/tags/v2.0.0:oldsha origin newsha:refs/tags/v2.0.0'

if [[ -z $step || $step == null ]]; then
  ko "u3/no step with id 'move' in job tag"
else
  # u3a: tag moves to the fetched tip of main, never to HEAD
  NEW=newsha OLD=oldsha run_step && ok "u3a/step passes" || ko "u3a/step failed: $(tail -2 $tmp/err)"
  grep -q '^git fetch .*refs/heads/main.*refs/tags/v2.0.0' $tmp/calls &&
    ok "u3a/fetches main and the tag" || ko "u3a/fetch: $(cat $tmp/calls)"
  grep -qxF "$lease" $tmp/calls && ok "u3a/push tip with lease" || ko "u3a/push: $(grep push $tmp/calls)"
  ! grep -q 'HEAD:refs/tags\|--force$\|--tags' $tmp/calls && ok "u3a/no HEAD push, no --force, no --tags" ||
    ko "u3a/old push: $(cat $tmp/calls)"
  fetch=$(grep -n '^git fetch' $tmp/calls | head -1 | cut -d: -f1)
  push=$(grep -n '^git push' $tmp/calls | cut -d: -f1)
  [[ -n $fetch && -n $push && $fetch -lt $push ]] && ok "u3a/fetch before push" || ko "u3a/order fetch=$fetch push=$push"
  grep -qx 'tag=v2.0.0' $tmp/output && grep -qx 'before=oldsha' $tmp/output &&
    ok "u3a/outputs tag and before" || ko "u3a/outputs: $(cat $tmp/output)"

  # u3b: tag already at the tip: no push, publish still runs
  NEW=oldsha OLD=oldsha run_step && ! grep -q '^git push' $tmp/calls &&
    ok "u3b/no push when tag is at tip" || ko "u3b/$(tail -2 $tmp/err) $(grep push $tmp/calls)"
  grep -qx 'before=oldsha' $tmp/output && ok "u3b/outputs before" || ko "u3b/outputs: $(cat $tmp/output)"

  # u3c: lease rejected (tag moved since read): the run fails
  NEW=newsha OLD=oldsha PUSH_FAIL=1 run_step && ko "u3c/lease failure ignored" || ok "u3c/lease failure fails the run"

  # u3d: values reach the shell through env, never through ${{ }}
  grep -q '\${{' <<<"$step" && ko "u3d/\${{ }} in run" || ok "u3d/no \${{ }} in run"
fi
is '.jobs.tag.outputs.tag' '${{ steps.move.outputs.tag }}' "u3/job output tag"
is '.jobs.tag.outputs.before' '${{ steps.move.outputs.before }}' "u3/job output before"

# u4: publish is a job of the same run, no dispatch in between
is '.jobs.publish.uses' ./.github/workflows/helm-publish.yaml "u4/calls helm-publish.yaml"
is '.jobs.publish.needs' tag "u4/needs tag"
is '.jobs.publish.with.tag' '${{ needs.tag.outputs.tag }}' "u4/with tag"
is '.jobs.publish.with.before' '${{ needs.tag.outputs.before }}' "u4/with before"
is '.jobs.publish.secrets' inherit "u4/secrets inherit"
is '.jobs.publish.permissions.contents' write "u4/contents write (chart git tag)"
is '.jobs.publish.permissions.id-token' write "u4/id-token write (AWS OIDC)"
grep -q 'gh workflow run' $f && ko "u4/still dispatches" || ok "u4/no dispatch"
is '.jobs.tag.permissions.actions' null "u4/no actions: write"

# actionlint
if out=$(docker run --rm -v "$root:/repo" -w /repo rhysd/actionlint:latest -no-color \
  .github/workflows/update-tag.yaml .github/workflows/helm-publish.yaml 2>&1); then
  ok "actionlint"
else
  ko "actionlint: $out"
fi

echo "---"
[[ $fails -eq 0 ]] && echo "ALL PASS" || { echo "$fails FAILED"; exit 1; }
