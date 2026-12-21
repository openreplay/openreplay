#!/usr/bin/env bash
# Checks which commit .github/workflows/patch-build-old.yaml builds from.
# The branch input is used when it exists on origin. Else the build falls
# back to the tag. The validate step runs against a local bare origin.
# The Build step runs with git and build scripts stubbed out.
# Needs: yq, git.
# Usage: bash .github/tests/patch-build-old-ref.sh
set -uo pipefail
root=$(git rev-parse --show-toplevel)
wf=$root/.github/workflows/patch-build-old.yaml
tmp=$(mktemp -d)
trap 'rm -rf $tmp' EXIT
fails=0
ok() { echo "PASS $1"; }
ko() { echo "FAIL $1"; fails=$((fails + 1)); }
export GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t \
  GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t

# origin:  c1 (tag v1.0.0, branch v1.0.0) <- c2 (branch patch)
#          c1 <- c3 (tag v2.0.0, not on branch patch)
git init -q --bare $tmp/origin.git
git init -q -b main $tmp/seed
(
  cd $tmp/seed
  c() { echo "$1" >"$1" && git add "$1" && git commit -q -m "$1"; }
  c c1 && git tag v1.0.0 && git branch v1.0.0
  git checkout -q -b patch && c c2
  git checkout -q -b other refs/tags/v1.0.0 && c c3 && git tag v2.0.0
  git push -q $tmp/origin.git refs/heads/patch refs/heads/v1.0.0 'refs/tags/*'
) || { echo "FAIL fixture"; exit 1; }
[[ $(git --git-dir=$tmp/origin.git log --format=%s refs/heads/patch | tr '\n' ' ') == 'c2 c1 ' &&
  $(git --git-dir=$tmp/origin.git log --format=%s refs/tags/v2.0.0 | tr '\n' ' ') == 'c3 c1 ' ]] ||
  { echo "FAIL fixture graph"; exit 1; }

validate() { # <branch> <tag> [origin url]: runs the step in a fresh clone
  rm -rf $tmp/work $tmp/env && : >$tmp/env
  git clone -q $tmp/origin.git $tmp/work 2>/dev/null
  git -C $tmp/work remote set-url origin "${3:-$tmp/origin.git}"
  yq '.jobs.deploy.steps[] | select(.name == "Validate tag commits are in branch") | .run' $wf |
    sed -e "s|\${{ github.event.inputs.branch }}|$1|g" -e "s|\${{ github.event.inputs.tag }}|$2|g" >$tmp/validate.sh
  (cd $tmp/work && GITHUB_ENV=$tmp/env bash -e $tmp/validate.sh >$tmp/out 2>&1)
}
build_ref() { sed -n 's/^BUILD_REF=//p' $tmp/env; }

# v1: branch is missing -> build from the tag, with a warning
validate nope v1.0.0; rc=$?
[[ $rc == 0 && $(build_ref) == refs/tags/v1.0.0 ]] && ok "v1/missing branch falls back to tag" ||
  ko "v1/rc=$rc ref='$(build_ref)' $(tail -2 $tmp/out)"
grep -q '::warning::' $tmp/out && ok "v1/warns" || ko "v1/no warning"

# v2: branch contains the tag -> build from the branch
validate patch v1.0.0; rc=$?
[[ $rc == 0 && $(build_ref) == refs/heads/patch ]] && ok "v2/branch used" ||
  ko "v2/rc=$rc ref='$(build_ref)' $(tail -2 $tmp/out)"

# v3: tag has commits that the branch does not have -> fail, no ref
validate patch v2.0.0; rc=$?
[[ $rc != 0 && -z $(build_ref) ]] && ok "v3/unmerged tag commits fail" ||
  ko "v3/rc=$rc ref='$(build_ref)'"

# v4: branch and tag share a name -> the branch wins
validate v1.0.0 v1.0.0; rc=$?
[[ $rc == 0 && $(build_ref) == refs/heads/v1.0.0 ]] && ok "v4/same-name branch used" ||
  ko "v4/rc=$rc ref='$(build_ref)' $(tail -2 $tmp/out)"

# v5: origin cannot be reached -> fail, do not fall back to the tag
validate patch v1.0.0 $tmp/missing.git; rc=$?
[[ $rc != 0 && -z $(build_ref) ]] && ok "v5/unreachable origin fails" ||
  ko "v5/rc=$rc ref='$(build_ref)'"

# b1-b2: Build step checks out BUILD_REF in both repos, not the branch input
mkdir -p $tmp/repo/{backend/cmd/http,api,frontend} $tmp/repo/scripts/helmcharts/openreplay/charts/frontend
echo 'AppVersion: "v1.0.0"' >$tmp/repo/scripts/helmcharts/openreplay/charts/frontend/Chart.yaml
cat >$tmp/build.sh <<'EOF'
bash() { :; }
cp() { :; }
git() {
  echo "git $*" >>$CALLS
  [[ $1 == clone ]] && mkdir -p "${@: -1}/openreplay/frontend"
  return 0
}
EOF
yq '.jobs.deploy.steps[] | select(.name == "Build") | .run' $wf |
  sed 's/\${{ github.event.inputs.services }}/frontend/' >>$tmp/build.sh
: >$tmp/calls
(cd $tmp/repo && CALLS=$tmp/calls BRANCH_NAME=nope BUILD_REF=refs/tags/v1.0.0 INPUT_TAG=v1.0.0 \
  MSAAS_REPO_FOLDER=$tmp/msaas /bin/bash $tmp/build.sh >/dev/null 2>$tmp/err) || ko "b0/build step failed: $(tail -2 $tmp/err)"
clone=$(grep -n '^git clone' $tmp/calls | cut -d: -f1)
first=$(grep -n -m1 -xF 'git fetch origin refs/tags/v1.0.0' $tmp/calls | cut -d: -f1)
[[ -n $first && -n $clone && $first -lt $clone ]] && grep -qxF 'git checkout FETCH_HEAD' $tmp/calls &&
  ok "b1/repo checks out BUILD_REF" || ko "b1/repo: $(tr '\n' ';' <$tmp/calls)"
[[ $(grep -cxF 'git fetch origin refs/tags/v1.0.0' $tmp/calls) == 2 ]] &&
  ok "b2/msaas fetches BUILD_REF" || ko "b2/msaas: $(tr '\n' ';' <$tmp/calls)"
grep -q 'nope' $tmp/calls && ko "b3/branch input still used: $(grep nope $tmp/calls)" || ok "b3/branch input not used"

echo "---"
[[ $fails -eq 0 ]] && echo "ALL PASS" || { echo "$fails FAILED"; exit 1; }
