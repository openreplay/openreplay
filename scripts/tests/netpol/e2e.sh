#!/bin/bash
# OR-4089 e2e: real OpenReplay EE user flows through the public LB.
# Run once with networkPolicy off (baseline) and once with it on.
# Each check prints PASS, FAIL or SKIP. Evidence goes to $RUN.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
NP_WORK=${NP_WORK:-/tmp/np}   # runs, caches, image tar; outside the repo
DOMAIN=${DOMAIN:?set DOMAIN to the OpenReplay domain}
export PATH=$NP_WORK/node/bin:$PATH
B=https://$DOMAIN
EMAIL=${EMAIL:-np-e2e@example.com}
PASS=${PASS:-Np-e2e-Passw0rd!}
RUN_ID=$(date +%s)
RUN=${RUN:-$NP_WORK/run/$RUN_ID}
mkdir -p "$RUN"
# Build the test page in the work dir, so the run does not change the repo.
W=$NP_WORK/web
mkdir -p $W && cp -r "$HERE"/web/{src,page,serve.mjs,drive.mjs,package.json,package-lock.json} $W/
[ -d $W/node_modules ] || (cd $W && npm ci --silent)
# npm ci installs only the playwright library. This gets the Chromium build
# that the library needs; it does nothing when that build is already there.
(cd $W && npx playwright install chromium) >"$RUN/playwright-install.log" 2>&1 ||
  { echo "FAIL: playwright install chromium, see $RUN/playwright-install.log"; exit 1; }
fails=0
declare -a SUMMARY

res() { # code status detail
  SUMMARY+=("$2 $1 $3")
  echo "$2: $1 $3"
  [ "$2" = FAIL ] && fails=$((fails + 1))
  return 0
}
j() { # method path [json] -> body to stdout, http code to $RUN/code
  local m=$1 p=$2 d=${3:-}
  curl -sS -m 30 -o "$RUN/body" -w '%{http_code}' -X "$m" "$B$p" \
    -H "Authorization: Bearer $JWT" -H 'Content-Type: application/json' \
    ${d:+--data "$d"} >"$RUN/code" 2>>"$RUN/curl.err"
  cat "$RUN/body"
}
code() { cat "$RUN/code"; }
wait_for() { # seconds cmd... : retry every 10 s until cmd succeeds
  local end=$((SECONDS + $1)); shift
  until "$@"; do [ $SECONDS -ge $end ] && return 1; sleep 10; done
}

echo "== run $RUN_ID on $B"

# E2: sign up (first run only), then sign in.
if [ "$(curl -sS -m 20 $B/api/signup | jq -r .data.tenants)" = false ]; then
  curl -sS -m 30 -X POST $B/api/signup -H 'Content-Type: application/json' \
    --data "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"fullname\":\"np e2e\",\"organizationName\":\"np\"}" \
    >"$RUN/signup.json"
fi
curl -sS -m 30 -X POST $B/api/login -H 'Content-Type: application/json' \
  --data "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}" >"$RUN/login.json"
JWT=$(jq -r '.jwt // empty' "$RUN/login.json")
SPOTJWT=$(jq -r '.spotJwt // empty' "$RUN/login.json")
if [ -n "$JWT" ]; then res E2 PASS "login"; else res E2 FAIL "$(head -c 200 "$RUN/login.json")"; echo "cannot continue"; exit 1; fi

# E1: chalice health check of every service and store.
j GET /api/healthz >"$RUN/health.json"
bad=$(jq -r '[.data|(.databases,.ingestionPipeline,.backendServices)|to_entries[]|select(.value.health!=true)|.key]|join(",")' "$RUN/health.json" 2>/dev/null)
if [ "$(code)" = 200 ] && [ -z "$bad" ]; then res E1 PASS "all services healthy"
else res E1 FAIL "http $(code) unhealthy: ${bad:-parse error}"; fi
ssl=$(jq -r '.data.ssl.health' "$RUN/health.json" 2>/dev/null)
res E1-ssl INFO "ssl.health=$ssl (no TLS on this box, chalice -> SITE_URL)"

# Project and API key.
j GET /v2/api/projects >"$RUN/projects.json"
PID=$(jq -r '.data[0].projectId' "$RUN/projects.json")
PKEY=$(jq -r '.data[0].projectKey' "$RUN/projects.json")
APIKEY=$(j GET /v2/api/account | jq -r '.data.apiKey')
echo "project $PID key $PKEY"

# Test page: config, bundle with sourcemap.
cat >$W/page/config.js <<EOF
window.__OR = { projectKey: "$PKEY", ingest: "$B/ingest", runId: "$RUN_ID" };
EOF
# A new CSS URL per run, so assets does not skip it as a duplicate (E4).
sed -i -E "s#(water\.css@2\.1\.1/out/water\.css)[^\"]*#\1?np=$RUN_ID#" $W/page/index.html
(cd $W && npx esbuild src/app.js --bundle --minify --sourcemap --outfile=page/static/app.js --log-level=warning)
pkill -f "node $W/serve.mjs" 2>/dev/null
node $W/serve.mjs & SERVE=$!
trap 'kill $SERVE 2>/dev/null' EXIT
sleep 1

# E8a: sourcemap upload (chalice -> S3 presign; upload through LB /sourcemaps).
JSURL=http://127.0.0.1:8096/static/app.js
curl -sS -m 30 -X PUT "$B/api/$PKEY/sourcemaps" -H "Authorization: $APIKEY" \
  -H 'Content-Type: application/json' --data "{\"URL\":[\"$JSURL\"]}" >"$RUN/sm.json"
SMURL=$(jq -r '.data[0] // empty' "$RUN/sm.json")
smup=$(curl -sS -m 30 -o /dev/null -w '%{http_code}' -T $W/page/static/app.js.map "$SMURL" 2>/dev/null)
[ "$smup" = 200 ] && res E8a PASS "map uploaded" || res E8a FAIL "presign=$(head -c 120 "$RUN/sm.json") upload=$smup"

# E10/E11 setup: webhook to a public catcher, series alert on session count.
# webhook.site allows 5 new URLs per IP per day. Reuse one; hook() filters by alertId.
HOOK=$(cat $NP_WORK/hook.uuid 2>/dev/null || true)
if [ -z "$HOOK" ] || [ "$(curl -s -m 15 -o /dev/null -w '%{http_code}' https://webhook.site/token/$HOOK/requests)" != 200 ]; then
  HOOK=$(curl -sS -m 20 -X POST https://webhook.site/token | jq -r '.uuid // empty')
  [ -n "$HOOK" ] && echo "$HOOK" >$NP_WORK/hook.uuid
fi
WHID=$(j PUT /v2/api/webhooks "{\"name\":\"np-$RUN_ID\",\"endpoint\":\"https://webhook.site/$HOOK\",\"authHeader\":\"Bearer np\"}" | jq -r '.data.webhookId')
SER=$(j POST /v2/api/$PID/cards '{"name":"np-all","metricType":"timeseries","metricOf":"sessionCount","metricFormat":"sessionCount","viewType":"lineChart","series":[{"name":"all","filter":{"filters":[],"eventsOrder":"then"}}]}' | jq -r '.data.series[0].seriesId')
ALID=$(j POST /v2/api/$PID/alerts "{\"name\":\"np-$RUN_ID\",\"detectionMethod\":\"threshold\",\"query\":{\"left\":$SER,\"operator\":\">\",\"right\":0},\"options\":{\"currentPeriod\":15,\"previousPeriod\":15,\"renotifyInterval\":720,\"message\":[{\"type\":\"webhook\",\"value\":\"$WHID\"}]}}" | jq -r '.data.alertId')
echo "webhook $WHID series $SER alert $ALID catcher $HOOK"

# E9 setup: OTLP log through the LB.
IKEY=$(j POST /v2/api/$PID/ingest-keys "{\"name\":\"np-$RUN_ID\"}" | jq -r '.data.key')
NS=$(date +%s%N)
otlp=$(curl -sS -m 30 -o "$RUN/otlp.out" -w '%{http_code}' -X POST $B/ingest/v1/otlp/v1/logs \
  -H "Authorization: Bearer $IKEY" -H 'Content-Type: application/json' \
  --data "{\"resourceLogs\":[{\"resource\":{\"attributes\":[{\"key\":\"service.name\",\"value\":{\"stringValue\":\"np-e2e\"}}]},\"scopeLogs\":[{\"logRecords\":[{\"timeUnixNano\":\"$NS\",\"severityText\":\"INFO\",\"body\":{\"stringValue\":\"np-e2e-$RUN_ID\"}}]}]}]}")
echo "otlp post http $otlp"

# E3/E6: real tracker session. Assist is checked while the page is live.
OUT_DIR=$RUN RUN_MS=60000 node $W/drive.mjs >"$RUN/drive.log" 2>&1 & DRIVE=$!
wait_for 60 grep -q '^SID=' "$RUN/drive.log"
SID=$(sed -n 's/^SID=//p' "$RUN/drive.log")
echo "session $SID"
# The UI uses the Go route (api_client.ts newApiUrls). EE chalice returns [] (F29).
live() { j POST /v2/api/$PID/assist/sessions '{"filters":[],"sort":"timestamp","order":"desc","limit":50,"page":1}' | jq -e --arg s "$SID" '.data.sessions[]|select(.sessionID==$s)' >/dev/null; }
if [ -n "$SID" ] && wait_for 50 live; then res E6 PASS "live session listed by assist"
else res E6 FAIL "session $SID not in /assist/sessions"; fi
wait $DRIVE
nb=$(sed -n 's/.*INGEST_NON2XX=//p' "$RUN/drive.log")
tot=$(sed -n 's/^INGEST_TOTAL=\([0-9]*\).*/\1/p' "$RUN/drive.log")
[ "${tot:-0}" -gt 0 ] && [ "${nb:-1}" = 0 ] && res E3-ingest PASS "$tot ingest calls, all 2xx" \
  || res E3-ingest FAIL "total=$tot non2xx=$nb $(grep INGEST_BAD "$RUN/drive.log" | head -2 | tr '\n' ' ')"

# E7: spot create, upload through presigned URLs, read back.
if [ -s "$RUN/preview.jpg" ] && [ -s "$RUN/video.webm" ]; then
  echo "{\"name\":\"np-$RUN_ID\",\"duration\":10000,\"preview\":\"data:image/jpeg;base64,$(base64 -w0 "$RUN/preview.jpg")\"}" >"$RUN/spot-req.json"
  curl -sS -m 30 -X POST $B/spot/v1/spots -H "Authorization: Bearer $SPOTJWT" \
    -H 'Content-Type: application/json' --data @"$RUN/spot-req.json" >"$RUN/spot.json"
  SPID=$(jq -r '.id // empty' "$RUN/spot.json")
  m=$(curl -sS -m 30 -o /dev/null -w '%{http_code}' -X PUT -H 'Content-Type: application/json' --data '[]' "$(jq -r .mobURL "$RUN/spot.json")")
  v=$(curl -sS -m 60 -o /dev/null -w '%{http_code}' -X PUT -H 'Content-Type: video/webm' --data-binary @"$RUN/video.webm" "$(jq -r .videoURL "$RUN/spot.json")")
  u=$(curl -sS -m 30 -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $SPOTJWT" $B/spot/v1/spots/$SPID/uploaded)
  st() { [ "$(j GET /spot/spots/$SPID/status | jq -r .status)" = processed ]; }
  wait_for 60 st; s=$(jq -r .status "$RUN/body")
  pv=$(curl -sS -m 30 -o /dev/null -w '%{http_code}' "$(j GET /spot/spots/$SPID | jq -r .spot.previewURL)")
  [ "$m$v$u" = 200200200 ] && [ "$s" = processed ] && [ "$pv" = 200 ] && res E7 PASS "spot $SPID processed, preview 200" \
    || res E7 FAIL "id=$SPID mob=$m video=$v uploaded=$u status=$s preview=$pv"
else res E7 FAIL "no preview/video from driver"; fi

# Session end: about 150 s after the last message, then search lists it.
found() { j POST /v2/api/$PID/sessions/search "{\"startTimestamp\":$(( (RUN_ID - 600) * 1000 )),\"endTimestamp\":$(( $(date +%s) * 1000 + 60000 )),\"limit\":50,\"page\":1,\"filters\":[],\"sort\":\"startTs\",\"order\":\"desc\"}" \
  | jq -e --arg s "$SID" '.data.sessions[]|select((.sessionId|tostring)==$s)' >/dev/null; }
if wait_for 420 found; then res E3-search PASS "session listed"; else res E3-search FAIL "session $SID not in search after 7 min"; fi

# E3: replay files are in minio and served through the LB (/mobs).
# storage uploads after session end, so fetch replay again on each try.
dom() {
  local u
  j GET /v2/api/$PID/sessions/$SID/replay >"$RUN/replay.json"
  u=$(jq -r '.data.domURL[0] // empty' "$RUN/replay.json")
  [ -n "$u" ] && [ "$(curl -sS -m 30 -o /dev/null -w '%{http_code}' "$u")" = 200 ]
}
if wait_for 240 dom; then
  res E3-replay PASS "domURL[0] 200 via LB"
else res E3-replay FAIL "domURL=$(jq -c '.data.domURL' "$RUN/replay.json" | head -c 200)"; fi

# E5: canvas recording uploaded and served.
# main writes <id>.webp.frames.zst (canvasFrames); canvasURL is the old .tar.zst.
cu=$(jq -r '(.data.canvasFrames // [])[0] // .data.canvasURL[0] // empty' "$RUN/replay.json")
if [ -n "$cu" ]; then
  c=$(curl -sS -m 30 -o /dev/null -w '%{http_code}' "$cu")
  [ "$c" = 200 ] && res E5-canvas PASS "canvas file 200" || res E5-canvas FAIL "canvas http $c"
else res E5-canvas FAIL "no canvasURL in replay ($(jq -c '.data.canvasURL' "$RUN/replay.json"))"; fi
res E5-mobile SKIP "mobile image upload needs the mobile tracker"

# E4: external CSS fetched by assets and stored in minio (sessions-assets).
# The minio image has no mc, and keys can be hashes. Count objects newer than
# the run start through a port-forward (evidence path, not filtered by policy).
MU=$(kubectl -n db get secret minio -o jsonpath='{.data.access-key}' | base64 -d)
MP=$(kubectl -n db get secret minio -o jsonpath='{.data.secret-key}' | base64 -d)
kubectl -n db port-forward svc/minio 19000:9000 >/dev/null 2>&1 & PF=$!; sleep 3
docker run --rm --network host -e AWS_ACCESS_KEY_ID="$MU" -e AWS_SECRET_ACCESS_KEY="$MP" \
  -e AWS_DEFAULT_REGION=us-east-1 amazon/aws-cli --endpoint-url http://127.0.0.1:19000 \
  s3api list-objects-v2 --bucket sessions-assets --output json > "$RUN/assets-list.json" 2>&1 || true
kill $PF 2>/dev/null || true
since=$(date -u -d "@$((RUN_ID - 60))" +%Y-%m-%dT%H:%M:%S)
na=$(jq --arg s "$since" '[.Contents[]? | select(.LastModified >= $s)] | length' "$RUN/assets-list.json" 2>/dev/null || echo 0)
[ "${na:-0}" -gt 0 ] && res E4 PASS "$na asset object(s) cached in this run" || res E4 FAIL "no new objects in sessions-assets ($(head -c 150 "$RUN/assets-list.json"))"

# E8b: the JS error resolves through chalice -> sourcemapreader -> minio.
EID=$(j GET /v2/api/$PID/sessions/$SID/events | jq -r '.data.errors[0].errorId // empty')
if [ -n "$EID" ]; then
  j GET /api/$PID/errors/$EID/sourcemaps >"$RUN/smr.json"
  if jq -e '.data.sourcemapUploaded==true and ((.data.trace|tostring)|test("src/app.js"))' "$RUN/smr.json" >/dev/null; then
    res E8b PASS "stack resolved to src/app.js"
  else res E8b FAIL "$(head -c 200 "$RUN/smr.json")"; fi
else res E8b FAIL "no error in session events"; fi

# E9: OTLP log reached ClickHouse (otlp -> collector -> kafka -> writer -> CH).
logq() { j POST /v2/api/$PID/logs/search "{\"startTime\":$(( (RUN_ID - 600) * 1000 )),\"endTime\":$(( $(date +%s) * 1000 + 60000 )),\"limit\":50}" \
  | jq -e --arg b "np-e2e-$RUN_ID" '(.data.logs // [])[]|select((.body|tostring)|contains($b))' >/dev/null; }
# O10: on main the collector -> CH insert fails on schema (F31, code 44). So judge
# the network: a ClickHouse server error proves collector -> CH is open; a dial or
# timeout error means it is blocked. The read path (api -> CH) must return 200.
[ "$otlp" = 200 ] && res E9-ingest PASS "LB -> otlp -> PG key check, http 200" || res E9-ingest FAIL "otlp post http $otlp"
if wait_for 60 logq; then res E9-export PASS "log found in CH"
else
  sc=$(cat "$RUN/code")
  [ "$sc" = 200 ] && res E9-search PASS "api -> CH logs/search http 200" || res E9-search FAIL "logs/search http $sc: $(head -c 150 "$RUN/body")"
  since=$(date -u -d "@$((RUN_ID))" +%Y-%m-%dT%H:%M:%SZ)
  # With otel-collector.kafka.enabled=true the writer pod exports to CH.
  exp=otel-collector-openreplay
  kubectl -n app get deploy "$exp-writer" >/dev/null 2>&1 && exp=$exp-writer
  kubectl -n app logs deploy/$exp --since-time="$since" >"$RUN/export.log" 2>&1 || true
  if grep -qE 'dial tcp|i/o timeout|connection refused|no route to host|context deadline' "$RUN/export.log"; then
    res E9-export FAIL "$exp network error: $(grep -m1 -oE '(dial tcp|i/o timeout|connection refused|no route to host|context deadline)[^\"]{0,80}' "$RUN/export.log")"
  elif grep -qE '"error": "code: [0-9]+' "$RUN/export.log"; then
    res E9-export PASS "$exp reached CH (server error: $(grep -m1 -oE 'code: [0-9]+, message: [^,\"]{0,60}' "$RUN/export.log"), F31)"
  else res E9-export FAIL "no export result in $exp log"; fi
fi

# E10/E11: tasks evaluated the alert and sent the webhook to the internet.
hook() { curl -sS -m 20 "https://webhook.site/token/$HOOK/requests?sorting=newest" | jq -e --arg a "$ALID" '.data[]|select((.content|fromjson|.alertId|tostring)==$a)' >/dev/null 2>&1; }
if wait_for 420 hook; then res E10-E11 PASS "alert webhook delivered"
else res E10-E11 FAIL "no webhook for alert $ALID at webhook.site/$HOOK"; fi
res E10-smtp SKIP "no SMTP server configured"

# E12: port probes and metadata block (probe.sh).
if [ "${SKIP_PROBE:-0}" = 1 ]; then res E12 SKIP "SKIP_PROBE=1"
elif bash "$HERE/probe.sh" >"$RUN/probe.log" 2>&1; then res E12 PASS "$(grep -c '^PASS' "$RUN/probe.log") probes"
else res E12 FAIL "$(grep '^FAIL' "$RUN/probe.log" | head -3 | tr '\n' ';')"; fi

echo
echo "== summary run $RUN_ID (evidence: $RUN)"
printf '%s\n' "${SUMMARY[@]}" | sort -k2
[ "$fails" -eq 0 ] && echo "E2E ALL PASS" || echo "E2E $fails FAILED"
[ "$fails" -eq 0 ]
