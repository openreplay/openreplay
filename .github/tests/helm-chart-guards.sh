#!/usr/bin/env bash
# Checks the install guards of the openreplay/databases charts and the
# OCI package produced by `make -C scripts/helmcharts package`.
# Needs: helm, yq, templater.
# Usage: bash .github/tests/helm-chart-guards.sh
set -uo pipefail
root=$(git rev-parse --show-toplevel)
charts=$root/scripts/helmcharts
V=1.28.0
tmp=$(mktemp -d)
trap 'rm -rf $tmp' EXIT
fails=0

ok() { echo "PASS $1"; }
ko() { echo "FAIL $1"; fails=$((fails + 1)); }
# expect_fail <name> <needle> <cmd...>: cmd must fail and print needle
expect_fail() {
  local name=$1 needle=$2; shift 2
  if out=$("$@" 2>&1); then ko "$name (rendered, expected failure)"; return; fi
  grep -qF -- "$needle" <<<"$out" && ok "$name" || ko "$name (missing '$needle' in: ${out:0:300})"
}
expect_ok() {
  local name=$1; shift
  out=$("$@" 2>&1) && ok "$name" || ko "$name (${out:0:300})"
}

templater -i $charts/vars.yaml -o $tmp/vars.yaml >/dev/null
cp $charts/vars.yaml $tmp/raw-vars.yaml

for c in databases openreplay; do
  # (a) no vars.yaml: fail with instructions
  expect_fail "a/$c no -f: download hint" "curl -sLO https://raw.githubusercontent.com/openreplay/openreplay/" \
    helm template $c $charts/$c
  expect_fail "a/$c no -f: templater hint" "templater -i vars.yaml -o vars.yaml" \
    helm template $c $charts/$c
  expect_fail "a/$c no -f: oci install hint" "oci://public.ecr.aws/op3nr3play/helm/$c" \
    helm template $c $charts/$c
  # (b) vars.yaml passed but not templated
  expect_fail "b/$c raw vars.yaml" "vars.yaml is not templated" \
    helm template $c $charts/$c -f $tmp/raw-vars.yaml
  # (c) templated vars.yaml renders
  expect_ok "c/$c templated vars.yaml" helm template $c $charts/$c -f $tmp/vars.yaml
done

# (i) leftover placeholders under minio.* only matter when minio is used.
# External-S3 installs (minio off) never fill them; global.s3 still counts.
ph='{{ randAlphaNum 20 }}'
cat >$tmp/minio-ph.yaml <<EOF
minio:
  enabled: false
  global:
    minio:
      accessKey: "$ph"
      secretKey: "$ph"
EOF
printf 'global:\n  s3:\n    accessKey: "%s"\n' "$ph" >$tmp/s3-ph.yaml
for c in databases openreplay; do
  m="helm template $c $charts/$c -f $tmp/vars.yaml -f $tmp/minio-ph.yaml"
  expect_ok "i/$c minio off ignores minio placeholders" $m
  expect_fail "i/$c minio on keeps guard" "vars.yaml is not templated" $m --set minio.enabled=true
  expect_fail "i/$c minio forceInit keeps guard" "vars.yaml is not templated" $m --set minio.forceInit=true
  expect_fail "i/$c s3 placeholder still caught" "vars.yaml is not templated" $m -f $tmp/s3-ph.yaml
done

# (d) published package
make -s -n -C $charts publish VERSION=$V DEST=$tmp/pkg 2>&1 |
  grep -q "helm push .* oci://public.ecr.aws/op3nr3play/helm" &&
  ok "d/publish targets op3nr3play" || ko "d/publish targets op3nr3play"
before=$(git -C $root status --porcelain -- scripts/helmcharts)
expect_ok "d/make package" make -C $charts package VERSION=$V DEST=$tmp/pkg
after=$(git -C $root status --porcelain -- scripts/helmcharts)
[[ $before == "$after" ]] && ok "d/source tree untouched" || ko "d/source tree modified: $after"
[[ $(yq '.offlineMigration.enabled' $charts/openreplay/values.yaml) == false ]] &&
  ok "d/source offlineMigration stays false" || ko "d/source offlineMigration changed"

for c in databases openreplay; do
  tgz=$tmp/pkg/$c-$V.tgz
  [[ -f $tgz ]] || { ko "d/$c package missing ($tgz)"; continue; }
  [[ $(helm show chart $tgz | yq .version) == "$V" ]] && ok "d/$c version" || ko "d/$c version"
  [[ $(helm show chart $tgz | yq .appVersion) == "v$V" ]] && ok "d/$c appVersion" || ko "d/$c appVersion"
  expect_fail "d/$c package keeps guard" "templater -i vars.yaml -o vars.yaml" helm template $c $tgz
done

tgz=$tmp/pkg/openreplay-$V.tgz
if [[ -f $tgz ]]; then
  vals=$(helm show values $tgz)
  [[ $(yq .offlineMigration.enabled <<<"$vals") == true ]] && ok "d/offlineMigration enabled" || ko "d/offlineMigration not enabled"
  [[ $(yq .offlineMigration.image.registry <<<"$vals") == ghcr.io/openreplay ]] && ok "d/image path unchanged" || ko "d/image path changed"
  helm template openreplay $tgz -f $tmp/vars.yaml 2>&1 | grep -q "image: \"ghcr.io/openreplay/migration:v$V\"" &&
    ok "d/job uses migration:v$V" || ko "d/job does not use migration:v$V"
fi

# (g) patch packages: chart version moves, AppVersion stays the release
P=1.28.7
expect_ok "g1/make package patch" make -C $charts package VERSION=$P CHARTS=openreplay DEST=$tmp/patch
tgz=$tmp/patch/openreplay-$P.tgz
if [[ -f $tgz ]]; then
  [[ $(helm show chart $tgz | yq .version) == "$P" ]] && ok "g1/version $P" || ko "g1/version not $P"
  [[ $(helm show chart $tgz | yq .appVersion) == v$V ]] && ok "g1/appVersion stays v$V" ||
    ko "g1/appVersion $(helm show chart $tgz | yq .appVersion)"
  helm template openreplay $tgz -f $tmp/vars.yaml 2>&1 | grep -q "image: \"ghcr.io/openreplay/migration:v$V\"" &&
    ok "g1/job uses migration:v$V" || ko "g1/job does not use migration:v$V"
fi
[[ ! -e $tmp/patch/databases-$P.tgz ]] && ok "g2/CHARTS=openreplay skips databases" || ko "g2/databases packaged"
expect_fail "g3/minor mismatch refused" "does not match AppVersion" \
  make -C $charts package VERSION=1.29.1 DEST=$tmp/bad
mkdir -p $tmp/src && cp -r $charts/openreplay $charts/databases $tmp/src/
yq e -i '.AppVersion = "v1.30.0"' $tmp/src/openreplay/Chart.yaml
expect_ok "g4/make package SRC" make -C $charts package VERSION=1.30.2 CHARTS=openreplay SRC=$tmp/src DEST=$tmp/src-pkg
[[ -f $tmp/src-pkg/openreplay-1.30.2.tgz && $(helm show chart $tmp/src-pkg/openreplay-1.30.2.tgz | yq .appVersion) == v1.30.0 ]] &&
  ok "g4/SRC AppVersion used" || ko "g4/SRC not used"

# (e) downstream-consumer options (#5217)
or_render() { helm template openreplay $charts/openreplay -f $tmp/vars.yaml "$@" 2>&1; }
subs=(api canvases chalice images sink spot storage)

# e1: shared RWX PVC plus extra persistence.volumes must still be valid YAML
{
  echo "global: {pvcRWXName: shared-pvc}"
  for s in "${subs[@]}"; do
    printf '%s:\n  persistence:\n    volumes:\n      - name: extra\n        emptyDir: {}\n' $s
  done
} >$tmp/pvc.yaml
if out=$(or_render -f $tmp/pvc.yaml); then
  n=$(yq 'select(.kind == "Deployment") | .spec.template.spec.volumes[] | select(.name == "extra") | .name' <<<"$out" | grep -c extra)
  [[ $n -eq ${#subs[@]} ]] && ok "e1/pvcRWXName + volumes in ${#subs[@]} subcharts" ||
    ko "e1/extra volume in $n of ${#subs[@]} deployments"
else
  ko "e1/pvcRWXName + volumes render (${out:0:300})"
fi

# e2: existingSecret keeps inline passwords out of openreplay-secrets
secret_keys() {
  or_render "$@" | yq 'select(.kind == "Secret" and .metadata.name == "openreplay-secrets") | .data | keys | .[]'
}
pw='PGPASSWORD|CLICKHOUSE_PASSWORD|MINIO_ACCESS_KEY|MINIO_SECRET_KEY'
[[ $(secret_keys | grep -cE "^($pw)$") -eq 4 ]] &&
  ok "e2/inline passwords without existingSecret" || ko "e2/inline passwords missing without existingSecret"
left=$(secret_keys --set global.postgresql.existingSecret=pg \
  --set global.clickhouse.existingSecret=ch --set global.s3.existingSecret=s3 | grep -E "^($pw)$")
[[ -z $left ]] && ok "e2/existingSecret drops inline passwords" ||
  ko "e2/existingSecret still writes: $(tr '\n' ' ' <<<"$left")"

# e3: kafkaMigration.enabled=false removes the kafka migration container
kafka_containers() {
  or_render --set forceKafkaMigration=true "$@" |
    yq 'select(.kind == "Job") | .spec.template.spec.containers[] | select(.name == "kafka") | .name' | grep -c kafka
}
[[ $(kafka_containers) -ge 1 ]] && ok "e3/kafka migration on by default" || ko "e3/kafka migration missing by default"
[[ $(kafka_containers --set kafkaMigration.enabled=false) -eq 0 ]] &&
  ok "e3/kafkaMigration.enabled=false skips kafka" || ko "e3/kafkaMigration.enabled=false still runs kafka"

# (f) S3 endpoint per auth mode. With IAM roles (IRSA) endpoint and keys
# are empty. AWS_ENDPOINT must stay empty then: aws-sdk-go v1 applies it to
# the STS client too, so AssumeRoleWithWebIdentity hits S3 and gets 405.
s3_env() {
  or_render --set vault.enabled=true "$@" |
    yq '(.spec.template.spec.containers[].env[]?, .spec.jobTemplate.spec.template.spec.containers[].env[]?)
        | select(.name == "AWS_ENDPOINT" or .name == "S3_HOST" or .name == "ASSETS_ORIGIN")
        | .name + "=" + (.value // "")' | grep =
}
irsa=(--set global.s3.endpoint= --set global.s3.accessKey= --set global.s3.secretKey=)
out=$(s3_env "${irsa[@]}")
bad=$(grep -E '^(AWS_ENDPOINT|S3_HOST)=.+' <<<"$out" | sort -u)
[[ -n $out && -z $bad ]] && ok "f1/IRSA renders empty S3 endpoint" ||
  ko "f1/IRSA renders S3 endpoint: $(tr '\n' ' ' <<<"$bad")"
[[ $(grep -c '^ASSETS_ORIGIN=https://s3.us-east-1.amazonaws.com/sessions-assets$' <<<"$out") -ge 1 &&
  $(grep -c '^ASSETS_ORIGIN=' <<<"$out") -eq $(grep -c '^ASSETS_ORIGIN=https://s3.us-east-1' <<<"$out") ]] &&
  ok "f2/IRSA keeps regional ASSETS_ORIGIN" || ko "f2/IRSA ASSETS_ORIGIN: $(grep ASSETS <<<"$out" | sort -u | tr '\n' ' ')"
vault=$(or_render --set vault.enabled=true --set global.enterpriseEditionLicense=x "${irsa[@]}" |
  yq 'select(.kind == "Job") | .spec.template.spec.containers[] | select(.name == "vault-s3-upload") | .args[0] // .command[-1]')
grep -q 'aws s3 cp' <<<"$vault" && ! grep -q -- '--endpoint \${AWS_ENDPOINT}' <<<"$vault" &&
  ok "f3/IRSA vault upload skips empty --endpoint" || ko "f3/vault upload passes --endpoint unguarded"
out=$(s3_env --set global.s3.endpoint=https://s3.example.com)
[[ -z $(grep -E '^(AWS_ENDPOINT|S3_HOST)=' <<<"$out" | grep -v '=https://s3.example.com$') ]] &&
  ok "f4/explicit endpoint passes through" || ko "f4/explicit endpoint not used everywhere"
out=$(s3_env --set global.s3.endpoint= --set global.s3.accessKey=k --set global.s3.secretKey=s)
[[ -z $(grep -E '^AWS_ENDPOINT=' <<<"$out" | grep -v '=https://s3.us-east-1.amazonaws.com$') ]] &&
  ok "f5/static keys keep regional AWS_ENDPOINT" || ko "f5/static keys AWS_ENDPOINT changed"

echo "---"
[[ $fails -eq 0 ]] && echo "ALL PASS" || { echo "$fails FAILED"; exit 1; }
