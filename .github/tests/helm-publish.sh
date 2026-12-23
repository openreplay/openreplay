#!/usr/bin/env bash
# Checks scripts/helmcharts/publish-patch.sh with aws and helm push/show
# stubbed. Packaging runs for real.
# Needs: helm, yq, git.
# Usage: bash .github/tests/helm-publish.sh
set -uo pipefail
root=$(git rev-parse --show-toplevel)
script=$root/scripts/helmcharts/publish-patch.sh
tmp=$(mktemp -d)
trap 'rm -rf $tmp' EXIT
fails=0
ok() { echo "PASS $1"; }
ko() { echo "FAIL $1"; fails=$((fails + 1)); }

# Stubs: aws prints $STUB/tags-<chart>, helm records push/show, rest is real
real_helm=$(command -v helm)
mkdir -p $tmp/bin
cat >$tmp/bin/aws <<'EOF'
#!/usr/bin/env bash
echo "aws $*" >>$STUB/calls
repo=$(sed -n 's/.*--repository-name helm\/\([a-z]*\).*/\1/p' <<<"$*")
cat $STUB/tags-$repo 2>/dev/null | tr '\n' '\t'
EOF
cat >$tmp/bin/helm <<EOF
#!/usr/bin/env bash
case "\$1" in
  push) [[ -n \${HELM_PUSH_FAIL:-} ]] && exit 1; echo "helm \$*" >>\$STUB/calls; cp "\$2" \$STUB/pushed/ ;;
  show) [[ \$3 == oci://* ]] && { echo "helm \$*" >>\$STUB/calls; exit 0; }; exec $real_helm "\$@" ;;
  *) exec $real_helm "\$@" ;;
esac
EOF
chmod +x $tmp/bin/*
export PATH=$tmp/bin:$PATH

# Fake release checkout: commit A (before), then optional chart edits.
# origin is a bare repo, so chart git tag pushes can be checked.
new_src() { # <AppVersion>
  rm -rf $tmp/src $tmp/stub $tmp/origin.git && mkdir -p $tmp/src/scripts/helmcharts $tmp/stub/pushed
  git init -q --bare $tmp/origin.git
  cp -r $root/scripts/helmcharts/{openreplay,databases} $tmp/src/scripts/helmcharts/
  yq e -i ".AppVersion = \"$1\"" $tmp/src/scripts/helmcharts/openreplay/Chart.yaml
  git -C $tmp/src init -q && git -C $tmp/src add -A && git -C $tmp/src -c user.name=t -c user.email=t@t commit -qm A
  git -C $tmp/src remote add origin $tmp/origin.git
  before=$(git -C $tmp/src rev-parse HEAD)
}
ctag() { git -C $tmp/src tag "$@"; }              # <name> [commit]: chart git tag
rtag() { git -C $tmp/origin.git rev-parse -q --verify "refs/tags/$1"; } # tag in origin
edit() { # <chart>
  echo "# patch" >>$tmp/src/scripts/helmcharts/$1/Chart.yaml
  git -C $tmp/src -c user.name=t -c user.email=t@t commit -qam "patch $1"
}
run() { STUB=$tmp/stub DEST=$tmp/stub/dist bash $script $tmp/src "$@" >$tmp/out 2>&1; }
calls() { cat $tmp/stub/calls 2>/dev/null; }
called() { grep -q "$1" <<<"$(calls)"; }

# p1: below 1.28 is skipped
new_src v1.27.0; edit openreplay
run $before && grep -q "below 1.28" $tmp/out && [[ -z $(calls) ]] &&
  ok "p1/1.27 skipped" || ko "p1/1.27 not skipped: $(tail -2 $tmp/out)"

# p2: only openreplay changed, next N is numeric max + 1
new_src v1.28.0; edit openreplay
printf '1.28.0\n1.28.6\n1.28.10\n1.29.0\n' >$tmp/stub/tags-openreplay
echo 1.28.0 >$tmp/stub/tags-databases
if run $before; then
  calls | grep -q "helm push .*openreplay-1.28.11.tgz oci://public.ecr.aws/op3nr3play/helm" &&
    ok "p2/openreplay 1.28.11 pushed" || ko "p2/push: $(calls)"
  calls | grep -q "helm show chart oci://public.ecr.aws/op3nr3play/helm/openreplay --version 1.28.11" &&
    ok "p2/push verified" || ko "p2/no verify: $(calls)"
  ! calls | grep -q databases && ok "p2/databases untouched" || ko "p2/databases touched: $(calls)"
  t=$tmp/stub/pushed/openreplay-1.28.11.tgz
  [[ -f $t && $(helm show chart $t | yq .appVersion) == v1.28.0 ]] &&
    ok "p2/appVersion v1.28.0" || ko "p2/appVersion wrong"
else
  ko "p2/run failed: $(tail -3 $tmp/out)"
fi

# p3: databases changed too, own N
new_src v1.28.0; edit openreplay; edit databases
echo 1.28.0 >$tmp/stub/tags-openreplay
printf '1.28.0\n1.28.1\n' >$tmp/stub/tags-databases
run $before && calls | grep -q "helm push .*databases-1.28.2.tgz" && calls | grep -q "helm push .*openreplay-1.28.1.tgz" &&
  ok "p3/both charts, own N" || ko "p3/$(tail -2 $tmp/out) $(calls)"

# p4: X.Y.0 missing (release not published by hand) fails
new_src v1.29.0; edit openreplay
printf '1.28.0\n1.28.3\n' >$tmp/stub/tags-openreplay
! run $before && grep -q "1.29.0 is not published" $tmp/out && ! calls | grep -q "helm push" &&
  ok "p4/missing 1.29.0 refused" || ko "p4/$(tail -2 $tmp/out)"

# p5: nothing changed, nothing published
new_src v1.28.0
run $before && [[ -z $(calls) ]] && ok "p5/unchanged skipped" || ko "p5/$(tail -2 $tmp/out) $(calls)"

# p6: DRY_RUN packages, never pushes
new_src v1.28.0; edit openreplay
echo 1.28.0 >$tmp/stub/tags-openreplay
DRY_RUN=1 run $before && [[ -f $tmp/stub/dist/openreplay-1.28.1.tgz ]] && ! calls | grep -q "helm push" &&
  ok "p6/dry run" || ko "p6/$(tail -2 $tmp/out) $(calls)"

# p7: unknown before commit fails
new_src v1.28.0; edit openreplay
! run 0000000000000000000000000000000000000000 && grep -q "not found" $tmp/out && ok "p7/bad before refused" || ko "p7/accepted bad before"

# p8: AppVersion must be vX.Y.Z
new_src latest; edit openreplay
! run $before && grep -q "not vX.Y.Z" $tmp/out && ok "p8/bad AppVersion refused" || ko "p8/$(tail -2 $tmp/out)"

# p9: the chart git tag gives "before", not the argument. Tag at A, chart
# changed in B, argument B: the change since the tag is still published.
new_src v1.28.0; ctag openreplay-1.28.3; edit openreplay
printf '1.28.0\n1.28.3\n' >$tmp/stub/tags-openreplay
head=$(git -C $tmp/src rev-parse HEAD)
run $head && called "helm push .*openreplay-1.28.4.tgz" &&
  ok "p9/before from chart git tag" || ko "p9/$(tail -2 $tmp/out) $(calls)"

# p10: chart git tag at HEAD, argument A: nothing changed since the tag
new_src v1.28.0; edit openreplay; ctag openreplay-1.28.3
printf '1.28.0\n1.28.3\n' >$tmp/stub/tags-openreplay
run $before && ! called "helm push" &&
  ok "p10/chart git tag wins over argument" || ko "p10/$(tail -2 $tmp/out) $(calls)"

# p11: after the push, openreplay-X.Y.N is pushed to origin at HEAD
new_src v1.28.0; edit openreplay
printf '1.28.0\n1.28.6\n' >$tmp/stub/tags-openreplay
head=$(git -C $tmp/src rev-parse HEAD)
if run $before; then
  [[ $(rtag openreplay-1.28.7) == "$head" ]] && ok "p11/chart git tag pushed at HEAD" ||
    ko "p11/origin tag: '$(rtag openreplay-1.28.7)' want $head"
  [[ -z $(rtag databases-1.28.1) ]] && ok "p11/no tag for unchanged chart" || ko "p11/databases tagged"
else
  ko "p11/run failed: $(tail -3 $tmp/out)"
fi

# p12: helm push fails: no chart git tag, so the next run publishes again
new_src v1.28.0; edit openreplay
printf '1.28.0\n1.28.6\n' >$tmp/stub/tags-openreplay
! HELM_PUSH_FAIL=1 run $before && [[ -z $(rtag openreplay-1.28.7) ]] &&
  [[ -z $(git -C $tmp/src tag -l 'openreplay-*') ]] &&
  ok "p12/no chart git tag without a push" || ko "p12/tagged after failed push: $(git -C $tmp/src tag -l)"

# p13: only X.Y tags of the same chart count. A 1.27 tag and a databases
# tag at HEAD do not hide the openreplay change since openreplay-1.28.3.
new_src v1.28.0; ctag openreplay-1.28.3; edit openreplay
ctag openreplay-1.27.9; ctag databases-1.28.5
printf '1.28.0\n1.28.3\n' >$tmp/stub/tags-openreplay
head=$(git -C $tmp/src rev-parse HEAD)
run $head && called "helm push .*openreplay-1.28.4.tgz" &&
  ok "p13/tag filtered by chart and X.Y" || ko "p13/$(tail -2 $tmp/out) $(calls)"

# p14: the latest tag is by version, not by name: 1.28.10 is after 1.28.9
new_src v1.28.0; edit openreplay; ctag openreplay-1.28.9 HEAD~1; ctag openreplay-1.28.10
printf '1.28.0\n1.28.10\n' >$tmp/stub/tags-openreplay
run $before && ! called "helm push" &&
  ok "p14/latest tag by version" || ko "p14/$(tail -2 $tmp/out) $(calls)"

# p15: DRY_RUN creates no chart git tag
new_src v1.28.0; edit openreplay
echo 1.28.0 >$tmp/stub/tags-openreplay
DRY_RUN=1 run $before && [[ -z $(git -C $tmp/src tag -l 'openreplay-*') && -z $(rtag openreplay-1.28.1) ]] &&
  ok "p15/dry run, no tag" || ko "p15/$(tail -2 $tmp/out) tags: $(git -C $tmp/src tag -l)"

echo "---"
[[ $fails -eq 0 ]] && echo "ALL PASS" || { echo "$fails FAILED"; exit 1; }
