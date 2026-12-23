#!/usr/bin/env bash
# Checks the helm-publish workflow wiring.
# Needs: yq, docker (for actionlint).
# Usage: bash .github/tests/helm-publish-workflows.sh
set -uo pipefail
root=$(git rev-parse --show-toplevel)
wf=$root/.github/workflows
fails=0
ok() { echo "PASS $1"; }
ko() { echo "FAIL $1"; fails=$((fails + 1)); }
is() { # <name> <yq expr> <file> <expected>
  local got
  got=$(yq "$2" "$3" 2>&1)
  [[ $got == "$4" ]] && ok "$1" || ko "$1 (got '$got', want '$4')"
}

p=$wf/helm-publish.yaml
# w1: called by update-tag.yaml, dispatched by patch-build-old.yaml and
# by hand. Both triggers take tag/before/dry_run with the same types.
is "w1/call and dispatch" '.on | keys | sort | join(",")' $p workflow_call,workflow_dispatch
is "w1/dispatch inputs" '.on.workflow_dispatch.inputs | keys | sort | join(",")' $p before,dry_run,tag
is "w1/call inputs" '.on.workflow_call.inputs | keys | sort | join(",")' $p before,dry_run,tag
for i in tag before dry_run; do
  is "w1/$i same type" ".on.workflow_call.inputs.$i.type" $p "$(yq ".on.workflow_dispatch.inputs.$i.type" $p)"
done
# w6: the run pushes the chart git tag (openreplay-X.Y.N) after the push
is "w6/contents write" '.permissions.contents' $p write
is "w6/src keeps git credentials" '.jobs.publish.steps[] | select(.with.path == "src") | .with.persist-credentials // true' $p true
# w2: OIDC from main, no environment (would change the OIDC subject)
is "w2/id-token write" '.permissions.id-token' $p write
is "w2/runs on main only" '.jobs.publish.if' $p "github.ref == 'refs/heads/main'"
is "w2/no environment" '.jobs.publish.environment' $p null
is "w2/role from secret" '.jobs.publish.steps[] | select(.uses == "aws-actions/configure-aws-credentials*") | .with.role-to-assume' $p '${{ secrets.HELM_PUBLISH_ROLE_ARN }}'
# w3: one publish at a time, so two runs never compute the same N
is "w3/concurrency" '.concurrency.cancel-in-progress' $p false
# w4: tooling from main, charts from the tag, script does the work
is "w4/tag checkout" '.jobs.publish.steps[] | select(.with.path == "src") | .with.ref' $p 'refs/tags/${{ inputs.tag }}'
is "w4/full history" '.jobs.publish.steps[] | select(.with.path == "src") | .with.fetch-depth' $p 0
yq '.jobs.publish.steps[].run' $p | grep -q 'tooling/scripts/helmcharts/publish-patch.sh "$PWD/src" "$BEFORE"' &&
  ok "w4/calls publish-patch.sh" || ko "w4/publish-patch.sh not called"
# w5: inputs never interpolated into shell
yq '.jobs.publish.steps[].run' $p | grep -q '\${{' && ko "w5/inputs interpolated in run" || ok "w5/inputs via env"

# actionlint
if out=$(docker run --rm -v "$root:/repo" -w /repo rhysd/actionlint:latest -no-color .github/workflows/helm-publish.yaml 2>&1); then
  ok "actionlint"
else
  ko "actionlint: $out"
fi

echo "---"
[[ $fails -eq 0 ]] && echo "ALL PASS" || { echo "$fails FAILED"; exit 1; }
