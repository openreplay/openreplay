#!/bin/bash
# Stub test for build-all.sh: no real docker, no real builds.
#  B1: it starts when NP_WORK does not exist yet
#  B2: it builds every image that it saves (docker image inspect passes)
#  B3: it saves every EE image that the chart runs, audits too
#  B4: each saved image has the tag that the chart renders, so k3s uses it
cd "$(dirname "$0")"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/src/scripts/dockerfiles/migration" "$T/src/scripts/helmcharts/openreplay"
cp ../../helmcharts/openreplay/Chart.yaml "$T/src/scripts/helmcharts/openreplay/"
# Each build.sh stub records the tag that the real one builds.
for d in backend api assist sourcemapreader otel-collector ee/audits; do
  mkdir -p "$T/src/$d"
  cat >"$T/src/$d/build.sh" <<EOF
case $d in
  backend) n=\${2:?service} ;; api) n=chalice ;; ee/audits) n=audits ;; *) n=$d ;;
esac
echo "\$DOCKER_REPO/\$n:\$IMAGE_TAG" >>"$T/built"
EOF
done
# docker stub: build and pull record a tag, inspect fails on a tag never made.
cat >"$T/bin/docker" <<EOF
#!/bin/bash
case \$1 in
  build) while [ \$# -gt 0 ]; do [ "\$1" = -t ] && echo "\$2" >>"$T/built"; shift; done ;;
  pull) echo "\$2" >>"$T/built" ;;
  image) shift 2; for i in "\$@"; do
           [ "\$i" = '>/dev/null' ] && continue
           grep -qxF "\$i" "$T/built" || { echo "missing \$i" >&2; exit 1; }
         done ;;
  save) printf "%s\\n" "\$@" >"$T/saved"; touch "\${@: -1}" ;;
esac
EOF
chmod +x "$T/bin/docker"
out=$(PATH="$T/bin:$PATH" OR_SRC="$T/src" NP_WORK="$T/work" bash build-all.sh 2>&1); rc=$?
grep -qE '^public.ecr.aws/p1t3u8a3/audits:' "$T/saved" 2>/dev/null || { echo "B3: audits image not saved"; rc=1; }
H=../../helmcharts
sed -E 's/\{\{[^}]*\}\}/x1234567890abcdef/g' $H/vars.yaml >"$T/vars.yaml"
helm template openreplay $H/openreplay -n app -f "$T/vars.yaml" --set global.enterpriseEditionLicense=x \
  --set global.domainName=or.example.com --set offlineMigration.enabled=true --set global.audits.enabled=true |
  grep -oE 'image: *"?[^ "]+' | sed -E 's/image: *"?//' | sort -u >"$T/rendered"
for i in $(grep -vE '^(save|-o)$|imgs-all.tar' "$T/saved" 2>/dev/null); do
  grep -qxF "$i" "$T/rendered" || { echo "B4: $i is not in the chart render"; rc=1; }
done
if [ $rc = 0 ] && grep -q BUILD_ALL_DONE <<<"$out"; then echo "TEST PASS"
else echo "TEST FAIL (rc=$rc)"; echo "$out" | tail -5; exit 1; fi
