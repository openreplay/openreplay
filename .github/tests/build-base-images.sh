#!/usr/bin/env bash
# Checks the build-base-images workflow wiring.
# Needs: yq, docker (for actionlint; shellcheck off, old noise).
# Usage: bash .github/tests/build-base-images.sh
set -uo pipefail
root=$(git rev-parse --show-toplevel)
wf=$root/.github/workflows/build-base-images.yaml
fails=0
ok() { echo "PASS $1"; }
ko() { echo "FAIL $1"; fails=$((fails + 1)); }
is() { # <name> <yq expr> <expected>
  local got
  got=$(yq "$2" "$wf" 2>&1)
  [[ $got == "$3" ]] && ok "$1" || ko "$1 (got '$got', want '$3')"
}

# b1: one failed image build must not block the merge of the others
is "b1/merge runs after partial build failure" '.jobs.merge.if' \
  "\${{ !cancelled() && needs.prepare.result == 'success' }}"
# b2: a merge leg without a digest for every platform fails, no partial push
is "b2/want = platform count" \
  '.jobs.merge.steps[] | select(.name == "Check digests") | .env.WANT' \
  "$(yq '.jobs.build.strategy.matrix.platform | length' "$wf")"
check=$(yq '.jobs.merge.steps[] | select(.name == "Check digests") | .run' "$wf")
d=$(mktemp -d); trap 'rm -rf $d' EXIT
touch "$d/aaa"
(cd "$d" && WANT=2 bash -ec "$check") >/dev/null 2>&1 &&
  ko "b2/one digest of two passes" || ok "b2/one digest of two fails"
touch "$d/bbb"
(cd "$d" && WANT=2 bash -ec "$check") >/dev/null 2>&1 &&
  ok "b2/two digests of two pass" || ko "b2/two digests of two fail"
rm -f "${d:?}"/*
(cd "$d" && WANT=2 bash -ec "$check") >/dev/null 2>&1 &&
  ko "b2/no digest passes" || ok "b2/no digest fails"

if out=$(docker run --rm -v "$root:/repo" -w /repo rhysd/actionlint:latest \
  -no-color -shellcheck= .github/workflows/build-base-images.yaml 2>&1); then
  ok "actionlint"
else
  ko "actionlint: $out"
fi

echo "failures: $fails"
exit $((fails > 0))
