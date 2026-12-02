#!/usr/bin/env bash
# Checks that both tag-moving workflows start helm-publish.yaml with the
# commit the tag pointed to before it moved. Steps run with git/gh stubbed.
# Needs: yq.
# Usage: bash .github/tests/helm-publish-dispatch.sh
set -uo pipefail
root=$(git rev-parse --show-toplevel)
wf=$root/.github/workflows
tmp=$(mktemp -d)
trap 'rm -rf $tmp' EXIT
fails=0
ok() { echo "PASS $1"; }
ko() { echo "FAIL $1"; fails=$((fails + 1)); }

cat >$tmp/stubs.sh <<'EOF'
git() {
  echo "git $*" >>$CALLS
  [[ $1 == rev-parse ]] && echo oldsha1234
  return 0
}
gh() { echo "gh $*" >>$CALLS; }
EOF
run_step() { # <workflow> <step name>
  : >$tmp/calls
  { cat $tmp/stubs.sh
    yq ".jobs.*.steps[] | select(.name == \"$2\") | .run" $wf/$1 | sed 's/\${{ env.LATEST_TAG }}/$LATEST_TAG/g'
  } >$tmp/step.sh
  (CALLS=$tmp/calls bash -e $tmp/step.sh >/dev/null 2>$tmp/err) || { echo "step failed: $(tail -2 $tmp/err)" >>$tmp/calls; }
}
dispatch='gh workflow run helm-publish.yaml --ref main -f tag=v1.28.0 -f before=oldsha1234'

# d1: update-tag reads the old tag commit, moves the tag, then dispatches
LATEST_TAG=v1.28.0 run_step update-tag.yaml "Push main branch to tag"
grep -qxF "$dispatch" $tmp/calls && ok "d1/update-tag dispatches" || ko "d1/update-tag: $(cat $tmp/calls)"
rp=$(grep -n 'git rev-parse' $tmp/calls | head -1 | cut -d: -f1)
push=$(grep -n 'git push origin HEAD:refs/tags/v1.28.0 --force' $tmp/calls | cut -d: -f1)
gh=$(grep -n '^gh ' $tmp/calls | cut -d: -f1)
[[ -n $rp && -n $push && -n $gh && $rp -lt $push && $push -lt $gh ]] &&
  ok "d1/order rev-parse < push < dispatch" || ko "d1/order rev-parse=$rp push=$push gh=$gh"

# d2: patch-build-old dispatches with the backup tag commit after the push
INPUT_TAG=v1.28.0 BACKUP_TAG=v1.28.0-backup-1 run_step patch-build-old.yaml "Publish helm charts"
grep -qxF "$dispatch" $tmp/calls && ok "d2/patch-build-old dispatches" || ko "d2/patch-build-old: $(cat $tmp/calls)"
grep -q 'git rev-parse v1.28.0-backup-1' $tmp/calls && ok "d2/before from backup tag" || ko "d2/before not from backup tag"
names=$(yq '.jobs.deploy.steps[].name' $wf/patch-build-old.yaml)
[[ $(grep -n 'Change commit timestamp' <<<"$names" | cut -d: -f1) -lt $(grep -n 'Publish helm charts' <<<"$names" | cut -d: -f1) ]] &&
  ok "d2/after tag push" || ko "d2/publish step before tag push"

# d3: GITHUB_TOKEN can dispatch
for f in update-tag.yaml patch-build-old.yaml; do
  [[ $(yq '.jobs.*.permissions.actions' $wf/$f) == write ]] && ok "d3/$f actions: write" || ko "d3/$f actions permission"
  [[ $(yq '.jobs.*.steps[] | select(.run == "*helm-publish*") | .env.GH_TOKEN' $wf/$f) == '${{ github.token }}' ]] &&
    ok "d3/$f GH_TOKEN" || ko "d3/$f GH_TOKEN missing"
done

echo "---"
[[ $fails -eq 0 ]] && echo "ALL PASS" || { echo "$fails FAILED"; exit 1; }
