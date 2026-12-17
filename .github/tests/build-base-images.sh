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

# b3: every image in the matrix has a Dockerfile (minio lost it in #4616)
all=$(yq '.jobs.prepare.steps[] | select(.id == "set-matrix") | .run' "$wf" |
  grep -oP "ALL_IMAGES='\K[^']+")
grep -q '"minio"' <<<"$all" && ok "b3/minio in matrix" || ko "b3/minio not in matrix: $all"
for img in $(jq -r '.[]' <<<"$all"); do
  ctx=$root/scripts/dockerfiles/${img%%:*}
  [[ $img == *:* ]] && ctx=$ctx/${img##*:}
  [[ -f $ctx/Dockerfile ]] && ok "b3/$img Dockerfile" || ko "b3/$img: no $ctx/Dockerfile"
done

# b4: tag that each image gets from its Dockerfile
ver=$(yq '.jobs.build.steps[] | select(.id == "app-version") | .run' "$wf")
tag_of() { # <image name>
  local out; out=$(mktemp)
  sed -e "s|\${{ steps.parse.outputs.context }}|$root/scripts/dockerfiles/$1|" \
    -e "s|\${{ steps.parse.outputs.name }}|$1|" \
    -e 's|\${{ steps.parse.outputs.version }}||' <<<"$ver" |
    GITHUB_OUTPUT=$out bash >/dev/null 2>&1
  grep -oP '^version=\K.*' "$out"; rm -f "$out"
}
[[ $(tag_of minio) == 2025 ]] && ok "b4/minio tag 2025" || ko "b4/minio tag '$(tag_of minio)', want 2025"
[[ $(tag_of kafka) == 4 ]] && ok "b4/kafka tag 4" || ko "b4/kafka tag '$(tag_of kafka)', want 4"

# b5: charts pull the kafka tag that the pipeline pushes
want=$(tag_of kafka)
for f in databases/values.yaml databases/charts/kafka/values.yaml \
  databases/charts/kafka/values-tls.yaml; do
  got=$(yq '.. | select(has("repository") and .repository == "ghcr.io/openreplay/kafka") | .tag' \
    "$root/scripts/helmcharts/$f")
  [[ $got == "$want" ]] && ok "b5/$f kafka tag $got" || ko "b5/$f kafka tag '$got', want '$want'"
done
got=$(yq '.kafkaMigration.image.registry + "/" + .kafkaMigration.image.repository + ":" + .kafkaMigration.image.tag' \
  "$root/scripts/helmcharts/openreplay/values.yaml")
[[ $got == "ghcr.io/openreplay/kafka:$want" ]] && ok "b5/kafka migration image $got" ||
  ko "b5/kafka migration image '$got', want ghcr.io/openreplay/kafka:$want"

if out=$(docker run --rm -v "$root:/repo" -w /repo rhysd/actionlint:latest \
  -no-color -shellcheck= .github/workflows/build-base-images.yaml 2>&1); then
  ok "actionlint"
else
  ko "actionlint: $out"
fi

echo "failures: $fails"
exit $((fails > 0))
