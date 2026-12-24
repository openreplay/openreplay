#!/bin/bash
# Builds every EE image the openreplay chart runs (except frontend, which only
# serves static files) from $OR_SRC (a repo checkout), plus the offline migration image.
# Tags match what the chart renders, so IfNotPresent uses the local images.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
NP_WORK=${NP_WORK:-/tmp/np}   # runs, caches, image tar; outside the repo
R=public.ecr.aws/p1t3u8a3
S=${OR_SRC:-$HOME/or-np2}
# The chart renders each image tag from its AppVersion.
T=$(sed -nE 's/^AppVersion: *"?([^" ]+)"?.*/\1/p' $S/scripts/helmcharts/openreplay/Chart.yaml)
[ -n "$T" ] || { echo "no AppVersion in $S/scripts/helmcharts/openreplay/Chart.yaml"; exit 1; }
export PUSH_IMAGE=0 DOCKER_REPO=$R
mkdir -p "$NP_WORK"
ok() { echo "BUILT $1"; }

cd $S/backend
for s in api assets canvases db ender http images otlp sink spot storage tasks; do
  IMAGE_TAG=$T-ee bash build.sh ee $s >$NP_WORK/build-$s.log 2>&1 && ok $s || { echo "FAILED $s"; tail -5 $NP_WORK/build-$s.log; exit 1; }
done
cd $S/api && IMAGE_TAG=$T-ee bash build.sh ee >$NP_WORK/build-chalice.log 2>&1 && ok chalice
cd $S/assist && IMAGE_TAG=$T-ee bash build.sh ee >$NP_WORK/build-assist.log 2>&1 && ok assist
cd $S/sourcemapreader && IMAGE_TAG=$T-ee bash build.sh ee >$NP_WORK/build-smr.log 2>&1 && ok sourcemapreader
cd $S/ee/audits && IMAGE_TAG=$T-ee bash build.sh ee >$NP_WORK/build-audits.log 2>&1 && ok audits
# The chart runs otel-collector without the -ee suffix.
cd $S/otel-collector && IMAGE_TAG=$T bash build.sh >$NP_WORK/build-otel-collector.log 2>&1 && ok otel-collector
cd $S && docker build -f scripts/dockerfiles/migration/Dockerfile -t ghcr.io/openreplay/migration:$T . >$NP_WORK/build-migration.log 2>&1 && ok migration

imgs="ghcr.io/openreplay/migration:$T $R/otel-collector:$T"
for s in api assets canvases db ender http images sink spot storage chalice assist sourcemapreader otlp tasks audits; do
  imgs="$imgs $R/$s:$T-ee"
done
docker image inspect $imgs >/dev/null   # fails if any tag is missing
docker save $imgs -o $NP_WORK/imgs-all.tar
ls -la $NP_WORK/imgs-all.tar
echo BUILD_ALL_DONE
