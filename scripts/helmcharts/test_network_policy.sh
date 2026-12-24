#!/usr/bin/env bash
# Guards OR-4089: NetworkPolicies isolate OpenReplay pods so that a compromised
# worker (SSRF) cannot reach databases, internal services or cloud metadata.
# Model: each pod that listens has an ingress allow list of its callers; every
# other caller is denied. One egress rule blocks the metadata IP 169.254.169.254.
# The policies render only with networkPolicy.enabled=true.
#
# The test renders both charts and evaluates the policies with a small
# NetworkPolicy evaluator (jq). Callers are derived from the rendered config:
# a pod whose env names a service host must be allowed to reach that service.
# Run: bash test_network_policy.sh   (needs helm, yq and jq on PATH)
set -u -o pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fails=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; fails=$((fails + 1)); }

# vars.yaml must be templated before helm accepts it (vars-guard).
VARS="$TMP/vars.yaml"
sed -E 's/\{\{[^}]*\}\}/x1234567890abcdef/g' "$HERE/vars.yaml" >"$VARS"
EE=(--set global.enterpriseEditionLicense=x --set global.domainName=or.example.com
  --set kafka.enabled=true --set connector.enabled=true
  --set global.audits.enabled=true)
OSS=(--set global.domainName=or.example.com)
ON=(--set networkPolicy.enabled=true)

# Bundle: {pods: [{ns,name,labels,ip,text}], pols: [{ns,name,spec}]}.
# Pseudo peers: ext (internet client), mon (Prometheus), mon-other (another
# pod in the monitoring namespace), stranger (pod in
# another namespace), imds (cloud metadata), pod-identity (EKS Pod Identity
# Agent), ecs-creds (ECS container credentials), web (internet host).
BUILD='[ .[] | select(.d != null) ] as $docs
| { pods: ([ $docs[] | select(.d.kind | IN("Deployment","StatefulSet","DaemonSet","Job","CronJob"))
      | .ns as $ns | .d as $d
      | ($d.spec.template // $d.spec.jobTemplate.spec.template) as $t
      | { ns: $ns, name: $d.metadata.name, kind: $d.kind, labels: ($t.metadata.labels // {}), ip: null,
          inits: [ ($t.spec.initContainers // [])[] | {name, text: tojson} ],
          text: ((($t.spec.containers // []) + ($t.spec.initContainers // [])) | tojson) } ]
    + [ {ns: "", name: "ext", labels: null, ip: "203.0.113.7"},
        {ns: "observability", name: "mon", labels: {"app.kubernetes.io/name": "prometheus"}, ip: null},
        {ns: "observability", name: "mon-other", labels: {"app.kubernetes.io/name": "grafana"}, ip: null},
        {ns: "default", name: "stranger", labels: {app: "x"}, ip: null},
        {ns: "", name: "imds", labels: null, ip: "169.254.169.254"},
        {ns: "", name: "pod-identity", labels: null, ip: "169.254.170.23"},
        {ns: "", name: "ecs-creds", labels: null, ip: "169.254.170.2"},
        {ns: "", name: "web", labels: null, ip: "1.1.1.1"} ]),
    pols: [ $docs[] | select(.d.kind == "NetworkPolicy") | {ns, name: .d.metadata.name, spec: .d.spec} ] }'

LIB='
def ip2n: split(".") | map(tonumber) | ((.[0] * 256 + .[1]) * 256 + .[2]) * 256 + .[3];
def in_cidr($ip): split("/") as $c | ($c[0] | ip2n) as $n | ($ip | ip2n) as $i
  | $i >= $n and $i < $n + pow(2; 32 - ($c[1] | tonumber));
def sel($labels):
  ((.matchLabels // {}) | to_entries | all(.[]; $labels[.key] == .value))
  and ((.matchExpressions // []) | all(.[]; . as $x | $labels[$x.key] as $v
    | if $x.operator == "In" then $v != null and ($x.values | index($v)) != null
      elif $x.operator == "NotIn" then $v == null or ($x.values | index($v)) == null
      elif $x.operator == "Exists" then $v != null
      else $v == null end));
def peer($src; $pns):
  if .ipBlock then
    $src.ip != null and (.ipBlock as $b | ($b.cidr | in_cidr($src.ip))
      and (($b.except // []) | all(.[]; in_cidr($src.ip) | not)))
  else
    $src.labels != null
    and (if .namespaceSelector then (.namespaceSelector | sel({"kubernetes.io/metadata.name": $src.ns}))
         else $src.ns == $pns end)
    and (if .podSelector then (.podSelector | sel($src.labels)) else true end)
  end;
def ports_ok($port): (.ports // []) | length == 0 or any(.[]; .port == $port);
def selected($pod; $type): [ .pols[] | select(.ns == $pod.ns
  and ((.spec.policyTypes // ["Ingress"]) | index($type)) != null
  and (.spec.podSelector | sel($pod.labels))) ];
def ingress_ok($src; $dst; $port): selected($dst; "Ingress") as $ps
  | ($ps | length) == 0 or ([ $ps[] as $p | ($p.spec.ingress // [])[]
      | ports_ok($port) and ((.from // []) | length == 0 or any(.[]; peer($src; $p.ns))) ] | any);
def egress_ok($src; $dst): selected($src; "Egress") as $ps
  | ($ps | length) == 0 or ([ $ps[] as $p | ($p.spec.egress // [])[]
      | (.to // []) | length == 0 or any(.[]; peer($dst; $p.ns)) ] | any);
def pod($n): first(.pods[] | select(.name == $n)) // error("no pod " + $n);
def has_pod($n): any(.pods[]; .name == $n);
def deps: [
  {re: "postgresql\\.db", dst: "postgresql", ports: [5432]},
  {re: "redis-master\\.db", dst: "redis-master", ports: [6379]},
  {re: "kafka\\.db", dst: "kafka", ports: [9092]},
  {re: "clickhouse-openreplay-clickhouse\\.db", dst: "databases-clickhouse", ports: [9000, 8123]},
  {re: "minio\\.db", dst: "minio", ports: [9000]},
  {re: "assist-openreplay", dst: "assist-openreplay", ports: [9001]},
  {re: "sourcemapreader-openreplay", dst: "sourcemapreader-openreplay", ports: [9000]},
  {re: "otel-collector-openreplay", dst: "otel-collector-openreplay", ports: [4318]} ];
'

render() { # out-file helm-args...
  local out=$1; shift
  {
    helm template openreplay "$HERE/openreplay" -n app -f "$VARS" "$@" |
      yq -o=json -I0 '.' | jq -c '{ns: "app", d: .}' &&
      helm template databases "$HERE/databases" -n db -f "$VARS" "$@" |
      yq -o=json -I0 '.' | jq -c '{ns: "db", d: .}'
  } >"$out.raw" || return 1
  jq -s "$BUILD" "$out.raw" >"$out"
}

B=""
q() { jq -r --arg a "${2:-}" --arg b "${3:-}" --argjson p "${4:-0}" "$LIB $1" "$B"; }
allow() { # src dst port
  if [ "$(q 'ingress_ok(pod($a); pod($b); $p)' "$1" "$2" "$3")" = true ]; then
    pass "$1 -> $2:$3 allowed"; else fail "$1 -> $2:$3 denied, want allowed"; fi
}
deny() { # src dst port
  if [ "$(q 'ingress_ok(pod($a); pod($b); $p)' "$1" "$2" "$3")" = false ]; then
    pass "$1 -> $2:$3 denied"; else fail "$1 -> $2:$3 allowed, want denied"; fi
}
report() { # jq program that prints PASS:/FAIL: lines
  local out; out="$(q "$1")"
  printf '%s\n' "$out"
  fails=$((fails + $(grep -c '^FAIL' <<<"$out")))
}

# Callers from config: each pod whose env names a service host can reach it.
CALLERS='[ .pods[] | select(.ns == "app" and .text != null) ] as $srcs
| . as $root
| [ $srcs[] as $s | deps[] as $d
    | select($d.dst != $s.name and ($s.text | test($d.re)) and ($root | has_pod($d.dst)))
    | $d.ports[] as $port
    | ($root | ingress_ok($s; pod($d.dst); $port)) as $ok
    | (if $ok then "PASS: " else "FAIL: " end) + "config caller \($s.name) -> \($d.dst):\($port)" ]
| if length == 0 then "FAIL: no config callers found" else .[] end'

# Every listening pod is isolated: some ingress policy selects it.
# Exceptions: efs-cleaner and clickhouse-backup listen on nothing.
ISOLATED='. as $root | .pods[] | select(.ns != "" and .ns != "default" and .ns != "observability")
| select(.name | IN("efs-cleaner", "clickhouse-backup") | not)
| . as $x
| if ($root | selected($x; "Ingress") | length) > 0 then "PASS: \(.name) isolated" else "FAIL: \(.name) not selected by any ingress policy" end'

# A new pod gets network about 1 s after it starts (kube-router adds its IP
# late). A Job that calls a store must wait for it in an init container, or
# its first call fails (F47 backup lost, F48 password hook failed).
WAITS='.pods[] | select(.kind | IN("Job", "CronJob"))
| select(.text | test("postgresql\\.db|redis-master\\.db|kafka\\.db|minio\\.db|clickhouse-openreplay-clickhouse"))
| if any(.inits[]; (.name | startswith("wait-for-")) or (.text | test("nc -zv")))
  then "PASS: job \(.name) waits for its store" else "FAIL: job \(.name) calls a store before it has network" end'

# No dead policy: each policy selects at least one pod of its namespace.
LIVE='. as $root | .pols[] | . as $p
| if any($root.pods[]; . as $x | .ns == $p.ns and .labels != null and ($p.spec.podSelector | sel($x.labels)))
  then "PASS: policy \(.name) selects pods" else "FAIL: policy \(.name) selects no pod" end'

# Each policy has one direction. kube-router (k3s) runs a two-direction policy
# for every packet to or from its pods, so its egress rule "to any pod" also
# accepted ingress between any two pods it selects (seen live on k3s v1.31).
ONE_TYPE='.pols[]
| if (.spec.policyTypes // ["Ingress"] | length) == 1 then "PASS: policy \(.name) has one direction"
  else "FAIL: policy \(.name) has policyTypes \(.spec.policyTypes | join(","))" end'

# Metrics on :8888 stay reachable for Prometheus and the chalice health check.
# Other pods in the monitoring namespace (mon-other) cannot reach them.
METRICS='. as $root | .pods[] | select(.ns == "app" and (.text | test("\"containerPort\":8888")))
| . as $d | (("mon", "chalice-openreplay") as $s
  | if ($root | ingress_ok(pod($s); $d; 8888)) then "PASS: \($s) -> \($d.name):8888 allowed"
    else "FAIL: \($s) -> \($d.name):8888 denied" end),
  (if ($root | ingress_ok(pod("mon-other"); $d; 8888)) then "FAIL: mon-other -> \($d.name):8888 allowed"
    else "PASS: mon-other -> \($d.name):8888 denied" end)'

# Egress: app and db pods reach the internet and other pods, never cloud
# metadata.
EGRESS='. as $root | .pods[] | select(.ns | IN("app", "db"))
| select(.name | IN("efs-cleaner") | not) | . as $s
| (("imds", "pod-identity", "ecs-creds") as $c
    | if ($root | egress_ok($s; pod($c))) then "FAIL: \(.name) -> \($c) allowed" else "PASS: \(.name) -> \($c) denied" end),
  (if ($root | egress_ok($s; pod("web"))) then "PASS: \(.name) -> internet allowed" else "FAIL: \(.name) -> internet denied" end),
  (if ($root | egress_ok($s; pod("postgresql"))) then "PASS: \(.name) -> db pods allowed" else "FAIL: \(.name) -> db pods denied" end)'

# B1: off by default -> no NetworkPolicy in either chart.
B="$TMP/ee-off.json"
if render "$B" "${EE[@]}"; then
  n="$(jq '.pols | length' "$B")"
  if [ "$n" -eq 0 ]; then pass "default render has no NetworkPolicy"; else
    fail "default render has $n NetworkPolicies"; fi
else fail "EE render (policies off) failed"; fi

# B2-B9: EE with policies on.
B="$TMP/ee-on.json"
if render "$B" "${EE[@]}" "${ON[@]}"; then
  # CALLERS sees only rendered pods; the audits worker must be one of them.
  if [ "$(q 'any(.pods[]; .name == "audits-openreplay")')" = true ]; then
    pass "audits worker rendered"; else fail "audits worker not rendered"; fi
  report "$CALLERS"
  report "$ISOLATED"
  report "$WAITS"
  report "$LIVE"
  report "$ONE_TYPE"
  report "$METRICS"
  report "$EGRESS"
  # Edge: the internet reaches only ingress-nginx; ingress-nginx reaches the
  # public backends and minio (pods reach minio through the public domain).
  allow ext openreplay-ingress-nginx-controller 443
  allow ext openreplay-ingress-nginx-controller 80
  allow mon openreplay-ingress-nginx-controller 9113
  deny mon-other openreplay-ingress-nginx-controller 9113
  deny ext api-openreplay 8080
  deny ext postgresql 5432
  for t in frontend-openreplay:8080 chalice-openreplay:8000 api-openreplay:8080 \
    http-openreplay:8080 canvases-openreplay:8080 images-openreplay:8080 \
    otlp-openreplay:8080 spot-openreplay:8080 assist-openreplay:9001 minio:9000; do
    allow openreplay-ingress-nginx-controller "${t%:*}" "${t#*:}"
  done
  # Denied: callers that are not in the allow list.
  deny frontend-openreplay postgresql 5432
  deny sourcemapreader-openreplay postgresql 5432
  deny openreplay-ingress-nginx-controller postgresql 5432
  deny assets-openreplay databases-clickhouse 9000
  deny http-openreplay assist-openreplay 9001
  deny http-openreplay sink-openreplay 8888
  deny frontend-openreplay chalice-openreplay 8000
  deny api-openreplay minio 9000
  for t in postgresql:5432 redis-master:6379 kafka:9092 databases-clickhouse:9000 \
    minio:9000 api-openreplay:8080 assist-openreplay:9001 \
    sourcemapreader-openreplay:9000 sink-openreplay:8888; do
    deny stranger "${t%:*}" "${t#*:}"
  done
  # Monitoring: only Prometheus pods, only on the store metrics ports.
  for t in postgresql:9187 redis-master:9121 databases-clickhouse:9363 minio:9000; do
    allow mon "${t%:*}" "${t#*:}"
    deny mon-other "${t%:*}" "${t#*:}"
  done
  for t in postgresql:5432 redis-master:6379 databases-clickhouse:9000 databases-clickhouse:8123 kafka:9092; do
    deny mon "${t%:*}" "${t#*:}"
  done
  # Inside ns db: replication and backup.
  allow clickhouse-backup databases-clickhouse 7171
  allow kafka kafka 9093
  # Migration Job (pre-upgrade hook) reaches every store it migrates.
  for t in postgresql:5432 databases-clickhouse:9000 kafka:9092 minio:9000; do
    allow databases-migrate "${t%:*}" "${t#*:}"
  done
else fail "EE render (policies on) failed"; fi

# B12: the password hook renders only with an old password; it must wait too.
B="$TMP/ee-pw.json"
if render "$B" "${EE[@]}" "${ON[@]}" --set postgresql.oldPostgresqlPassword=x; then
  report "$WAITS"
  if q 'any(.pods[]; .name == "update-db-passwords")' | grep -q true; then
    pass "password hook rendered"; else fail "password hook not rendered"; fi
else fail "EE render with old password failed"; fi

# B13: otel-collector in kafka mode. The collector writes to kafka, and the
# writer pod moves the logs from kafka to ClickHouse.
B="$TMP/ee-otel-kafka.json"
if render "$B" "${EE[@]}" "${ON[@]}" --set otel-collector.kafka.enabled=true; then
  if [ "$(q 'any(.pods[]; .name == "otel-collector-openreplay-writer")')" = true ]; then
    pass "otel writer rendered"; else fail "otel writer not rendered"; fi
  report "$CALLERS"
  report "$ISOLATED"
  report "$METRICS"
  report "$EGRESS"
  allow otel-collector-openreplay kafka 9092
  allow otel-collector-openreplay-writer kafka 9092
  allow otel-collector-openreplay-writer databases-clickhouse 9000
else fail "EE render with otel kafka mode failed"; fi

# B14: kafka with the SSL listener. Clients can use 9094 as well as 9092.
B="$TMP/ee-kafka-ssl.json"
if render "$B" "${EE[@]}" "${ON[@]}" --set kafka.listeners.ssl.enabled=true --set kafka.tls.enabled=true; then
  allow api-openreplay kafka 9092
  allow api-openreplay kafka 9094
  allow sink-openreplay kafka 9094
  deny frontend-openreplay kafka 9094
  deny stranger kafka 9094
else fail "EE render with kafka SSL failed"; fi

# B15: a namespace quota can need resources on every container. The backup
# wait init container (added for the policies) must use backupCronResources.
B="$TMP/ee-backup-res.json"
if render "$B" "${EE[@]}" --set clickhouse.backupCronResources.requests.cpu=10m; then
  n="$(q '[.pods[] | select(.name == "clickhouse-backup") | .inits[].text | fromjson
    | select(.resources.requests.cpu != "10m")] | length')"
  if [ "$n" = 0 ]; then pass "backup init containers use backupCronResources"
  else fail "$n backup init containers without backupCronResources"; fi
else fail "EE render with backup resources failed"; fi

# B16: an operator can open the metrics ports to every monitoring pod.
# Helm merges maps, so the default label must be set to null, not {}.
B="$TMP/ee-mon-all.json"
if render "$B" "${EE[@]}" "${ON[@]}" --set 'networkPolicy.monitoringPodSelector.app\.kubernetes\.io/name=null'; then
  allow mon-other postgresql 9187
  deny mon-other postgresql 5432
else fail "EE render with all monitoring pods failed"; fi

# B20: the same override opens the app metrics ports to every monitoring pod.
B="$TMP/ee-app-mon-all.json"
if render "$B" "${EE[@]}" "${ON[@]}" --set 'networkPolicy.monitoringPodSelector.app\.kubernetes\.io/name=null'; then
  allow mon-other api-openreplay 8888
  allow mon-other openreplay-ingress-nginx-controller 9113
  deny mon-other api-openreplay 8080
else fail "EE render with all monitoring pods (app) failed"; fi

# B17: an operator can remove a credential endpoint from the block list, for
# example when a workload gets its cloud role from EKS Pod Identity.
egress() { # src dst want(true|false)
  if [ "$(q 'egress_ok(pod($a); pod($b))' "$1" "$2")" = "$3" ]; then
    pass "$1 -> $2 egress $3"; else fail "$1 -> $2 egress want $3"; fi
}
B="$TMP/ee-blocked.json"
if render "$B" "${EE[@]}" "${ON[@]}" --set 'networkPolicy.blockedCIDRs={169.254.169.254/32}'; then
  for s in api-openreplay postgresql; do
    egress "$s" pod-identity true
    egress "$s" imds false
  done
else fail "EE render with a custom block list failed"; fi

# B18: an empty block list removes the except list, and pods reach metadata.
B="$TMP/ee-unblocked.json"
if render "$B" "${EE[@]}" "${ON[@]}" --set 'networkPolicy.blockedCIDRs=null'; then
  for s in api-openreplay postgresql; do egress "$s" imds true; done
else fail "EE render with no block list failed"; fi

# B19: a store nameOverride changes the pod label. The policy must follow the
# label, or no policy selects the store and every pod can reach it.
B="$TMP/ee-name-override.json"
if render "$B" "${EE[@]}" "${ON[@]}" --set postgresql.nameOverride=pg2 \
  --set redis.nameOverride=rd2 --set clickhouse.nameOverride=ch2 \
  --set kafka.nameOverride=kf2 --set minio.nameOverride=mn2; then
  report "$ISOLATED"
  for t in postgresql:5432 redis-master:6379 kafka:9092 databases-ch2:9000; do
    allow api-openreplay "${t%:*}" "${t#*:}"
    deny stranger "${t%:*}" "${t#*:}"
  done
  allow sourcemapreader-openreplay minio 9000
  deny stranger minio 9000
else fail "EE render with store nameOverride failed"; fi

# B21: the postgresql chart listens on global.postgresql.servicePort, else on
# postgresql.service.port. The policy must open the port that it listens on.
for p in "postgresql.service.port=5433" "global.postgresql.servicePort=5434"; do
  B="$TMP/ee-pg-port.json"; port=${p##*=}
  if render "$B" "${EE[@]}" "${ON[@]}" --set "$p"; then
    allow api-openreplay postgresql "$port"
    deny api-openreplay postgresql 5432
    deny stranger postgresql "$port"
  else fail "EE render with $p failed"; fi
done

# B10: OSS (no kafka, connector) renders, and has no dead policies.
B="$TMP/oss-on.json"
if render "$B" "${OSS[@]}" "${ON[@]}"; then
  report "$CALLERS"
  report "$LIVE"
  report "$ONE_TYPE"
  report "$ISOLATED"
else fail "OSS render (policies on) failed"; fi

# B11: the app policies allow edge traffic only from the bundled ingress-nginx.
# Without it the render must fail, not silently block all user traffic.
if out="$(helm template openreplay "$HERE/openreplay" -n app -f "$VARS" "${OSS[@]}" "${ON[@]}" \
  --set ingress-nginx.enabled=false 2>&1)"; then
  fail "render with networkPolicy and no ingress-nginx succeeded"
elif grep -q 'networkPolicy.enabled needs ingress-nginx.enabled' <<<"$out"; then
  pass "render without ingress-nginx fails with a clear message"
else fail "render without ingress-nginx failed for another reason: $out"; fi

echo
if [ "$fails" -eq 0 ]; then echo "ALL PASS"; else echo "$fails FAILED"; exit 1; fi
