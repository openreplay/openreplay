#!/bin/bash
# Live NetworkPolicy probes for OR-4089 on a k3s (kube-router) cluster.
# Each probe pod copies the labels of a real workload; nc tests one flow.
set -u
IMG=busybox:1.36
fails=0
A=app.kubernetes.io

# Ports of the real workload with these labels, as JSON. ingress-nginx looks up
# the Service's named targetPort in every selected pod, also NotReady ones.
ports() { # ns labels
  [ -z "$2" ] && { echo '[]'; return; }
  kubectl -n "$1" get pod -l "$2" -o json 2>/dev/null | python3 -c '
import json,sys
items=[p for p in json.load(sys.stdin)["items"] if not p["metadata"]["name"].startswith("np-")]
out=[]
for c in (items[0]["spec"]["containers"] if items else []):
    for p in c.get("ports",[]):
        q={k:p[k] for k in ("name","containerPort","protocol") if k in p}
        if q not in out: out.append(q)
print(json.dumps(out))'
}
mk() { # name ns labels
  # Probe pods copy real workload labels, so Services select them too (F33).
  # A readiness probe that always fails keeps them out of the traffic, and the
  # copied ports keep ingress-nginx able to resolve named target ports.
  local p; p=$(ports "$2" "$3")
  kubectl -n "$2" run "np-$1" --image=$IMG --restart=Never ${3:+--labels=$3} \
    --override-type=strategic --overrides='{"spec":{"containers":[{"name":"np-'"$1"'","ports":'"$p"',"readinessProbe":{"exec":{"command":["false"]},"periodSeconds":5}}]}}' \
    --command -- sleep 3600 >/dev/null 2>&1
}
# Baseline (no NetworkPolicy in the cluster): every flow is open, so each
# probe wants open. With policies, the deny probes want closed.
np=$(kubectl get netpol -A --no-headers) || { echo "FAIL: cannot list NetworkPolicies"; exit 1; }
if [ -n "$np" ]; then DENY=closed; else DENY=open; echo "== baseline: no policies, every flow open"; fi
kubectl create ns observability >/dev/null 2>&1 || true
mk api app "$A/name=api,$A/instance=openreplay"
mk chalice app "$A/name=chalice,$A/instance=openreplay"
mk frontend app "$A/name=frontend,$A/instance=openreplay"
mk http app "$A/name=http,$A/instance=openreplay"
mk edge app "$A/name=ingress-nginx,$A/instance=openreplay"
mk smr app "$A/name=sourcemapreader,$A/instance=openreplay"
mk migrate app "$A/name=databases-migrate,$A/instance=openreplay"
mk pg db "$A/name=postgresql,$A/instance=databases"
mk stranger default ""
# np-mon has the label that the Prometheus Operator sets on Prometheus pods.
mk mon observability "$A/name=prometheus"
for p in app/np-api app/np-chalice app/np-frontend app/np-http app/np-edge app/np-smr \
  app/np-migrate db/np-pg default/np-stranger observability/np-mon; do
  kubectl -n "${p%/*}" wait --for=jsonpath='{.status.phase}'=Running "pod/${p#*/}" --timeout=120s >/dev/null
done
# kube-router adds new pod IPs to its ipsets some seconds after start.
sleep 20

probe() { # want ns/pod host port
  local want=$1 p=$2 host=$3 port=$4 got
  if kubectl -n "${p%/*}" exec "${p#*/}" -- nc -z -w 3 "$host" "$port" >/dev/null 2>&1
  then got=open; else got=closed; fi
  if [ "$got" = "$want" ]; then echo "PASS: ${p#*/np-} -> $host:$port $got"
  else echo "FAIL: ${p#*/np-} -> $host:$port $got, want $want"; fails=$((fails + 1)); fi
}

PG=postgresql.db.svc.cluster.local
RD=redis-master.db.svc.cluster.local
MN=minio.db.svc.cluster.local
CH=clickhouse-openreplay-clickhouse.db.svc.cluster.local
ASSIST=assist-openreplay.app.svc.cluster.local
SMR=sourcemapreader-openreplay.app.svc.cluster.local
FE=frontend-openreplay.app.svc.cluster.local
CHAL=chalice-openreplay.app.svc.cluster.local
API=api-openreplay.app.svc.cluster.local
EDGE=openreplay-ingress-nginx-controller.app.svc.cluster.local

echo "== allowed: callers in the lists"
probe open app/np-api $PG 5432
probe open app/np-api $RD 6379
probe open app/np-api $CH 9000
probe open app/np-api $ASSIST 9001
probe open app/np-chalice $ASSIST 9001
probe open app/np-chalice $SMR 9000
probe open app/np-chalice $API 8888
probe open app/np-edge $FE 8080
probe open app/np-edge $CHAL 8000
probe open app/np-edge $API 8080
probe open app/np-edge $MN 9000
probe open app/np-smr $MN 9000
# otlp -> otel-collector:4318 is not probed: no otel-collector image for v1.28.0.
probe open app/np-migrate $PG 5432
probe open app/np-migrate $CH 9000
probe open app/np-migrate $MN 9000
probe open default/np-stranger $EDGE 80
probe open observability/np-mon $API 8888

echo "== denied: callers not in the lists"
probe $DENY app/np-frontend $PG 5432
probe $DENY app/np-frontend $RD 6379
probe $DENY app/np-frontend $MN 9000
probe $DENY app/np-http $ASSIST 9001
probe $DENY app/np-api $SMR 9000
probe $DENY app/np-http $API 8888
probe $DENY default/np-stranger $API 8080
probe $DENY default/np-stranger $FE 8080
probe $DENY default/np-stranger $PG 5432
probe $DENY default/np-stranger $RD 6379
probe $DENY default/np-stranger $MN 9000
probe $DENY default/np-stranger $CH 9000
probe $DENY default/np-stranger $API 8888
# Prometheus reaches only the store metrics ports, not the data ports.
probe $DENY observability/np-mon $PG 5432
probe $DENY observability/np-mon $CH 9000

echo "== egress"
probe open app/np-api 1.1.1.1 443
# Metadata: a listener on 169.254.169.254:80 on the node. The pod without a
# policy proves the listener is reachable; the app pod must be blocked.
probe open default/np-stranger 169.254.169.254 80
probe $DENY app/np-api 169.254.169.254 80
probe $DENY app/np-edge 169.254.169.254 80
probe $DENY db/np-pg 169.254.169.254 80

echo
if [ "$fails" -eq 0 ]; then echo "ALL PASS"; else echo "$fails FAILED"; fi
kubectl -n app delete pod np-api np-chalice np-frontend np-http np-edge np-smr np-migrate \
  --wait=false >/dev/null 2>&1
kubectl delete pod np-stranger -n default --wait=false >/dev/null 2>&1
kubectl delete pod np-pg -n db --wait=false >/dev/null 2>&1
kubectl delete pod np-mon -n observability --wait=false >/dev/null 2>&1
[ "$fails" -eq 0 ]
