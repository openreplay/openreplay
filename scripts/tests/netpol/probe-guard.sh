#!/bin/bash
# Test for F33: probe.sh must not change Service routing.
#  G1: while probe pods exist, no np-* pod IP is a READY endpoint of any Service.
#  G2: after all probe pods are gone, /api/ through the LB is not 502.
#  G3: ingress-nginx logs no 'error finding named port' during the run.
HERE=$(cd "$(dirname "$0")" && pwd)
NP_WORK=${NP_WORK:-/tmp/np}   # runs, caches, image tar; outside the repo
D=${DOMAIN:?set DOMAIN to the OpenReplay domain}
T0=$(date -u +%FT%TZ)
bash "$HERE/probe.sh" > $NP_WORK/probe-guard.out 2>&1 & P=$!
bad=0; seen=0
while kill -0 $P 2>/dev/null; do
  ips=$(kubectl get pods -A -o jsonpath='{range .items[?(@.metadata.name)]}{.metadata.name} {.status.podIP}{"\n"}{end}' | awk '/^np-/ && $2!=""{print $2}')
  if [ -n "$ips" ]; then seen=1
    rdy=$(kubectl get endpointslices -A -o jsonpath='{range .items[*].endpoints[?(@.conditions.ready==true)]}{.addresses[0]}{"\n"}{end}')
    for ip in $ips; do echo "$rdy" | grep -qx "$ip" && { echo "G1 FAIL: probe pod $ip is a ready endpoint"; bad=1; }; done
  fi
  [ $bad = 1 ] && break; sleep 2
done
wait $P; prc=$?
for i in $(seq 1 60); do kubectl get pods -A --no-headers 2>/dev/null | grep -q ' np-' || break; sleep 2; done
sleep 10
code=$(curl -sk -o /dev/null -m 5 -w '%{http_code}' https://$D/api/)
[ $seen = 1 ] || { echo "G1 FAIL: never saw probe pods"; bad=1; }
[ $bad = 0 ] && echo "G1 PASS"
if [ "$code" = 502 ]; then echo "G2 FAIL: /api/ = 502 after probes"; bad=1; else echo "G2 PASS: /api/ = $code"; fi
n=$(kubectl -n app logs deploy/openreplay-ingress-nginx-controller --since-time=$T0 2>/dev/null | grep -c "error finding named port")
if [ "$n" -gt 0 ]; then echo "G3 FAIL: $n named-port errors in ingress-nginx"; bad=1; else echo "G3 PASS"; fi
echo "probe.sh rc=$prc $(grep -c ^PASS $NP_WORK/probe-guard.out) PASS $(grep -c ^FAIL $NP_WORK/probe-guard.out) FAIL"
exit $bad
