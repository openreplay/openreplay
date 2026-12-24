#!/bin/bash
# Usage: np-run.sh <run-dir>
# Runs e2e.sh and records policy drop evidence around it:
#  - NFLOG group 100 packets during the run (k3s logs policy drops there)
#  - a pod map every 3 s, so drops from pods that are gone can be named
# Then np-classify.py sorts each drop: probe, metadata, startup (F32), unknown.
# kube-router rebuilds its chains on each sync and resets the counters, so
# iptables counter deltas are no evidence (F35).
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
NP_WORK=${NP_WORK:-/tmp/np}   # runs, caches, image tar; outside the repo
RUN=${1:?run dir}
mkdir -p "$RUN"
date -u +%F >"$RUN/run-date.txt"
# pcap keeps the NFLOG prefix (text tcpdump drops it). F34 needs the prefix.
sudo timeout 3600 tcpdump -nn -i nflog:100 -U -w "$RUN/nflog.pcap" 2>"$RUN/nflog.err" & TD=$!
( while :; do
    now=$(date -u +%FT%TZ)
    kubectl get pods -A -o jsonpath='{range .items[*]}{.metadata.namespace}/{.metadata.name} {.status.podIP} {.status.startTime}{"\n"}{end}' 2>/dev/null |
      awk -v n="$now" 'NF==3{print n, $0}' >>"$RUN/podmap.txt"
    sleep 3
  done ) & PM=$!
RUN=$RUN bash "$HERE/e2e.sh" >"$RUN/e2e.log" 2>&1; rc=$?
sleep 2; sudo pkill -f "nflog:100 -U -w $RUN/nflog.pcap"; kill $PM 2>/dev/null; sleep 1
sed -n '/== summary/,$p' "$RUN/e2e.log" | grep -E '^(PASS|FAIL|SKIP|INFO|E2E)'
# The run passes only with full drop evidence and no unknown drop.
bad() { echo "FAIL: $1"; rc=1; }
[ -s "$RUN/nflog.pcap" ] || bad "no NFLOG capture: $(head -1 "$RUN/nflog.err")"
sudo python3 "$HERE/nflog-prefix.py" "$RUN/nflog.pcap" >"$RUN/nflog.txt" || bad "NFLOG parser failed"
echo "nflog packets: $(wc -l <"$RUN/nflog.txt")"
python3 "$HERE/np-classify.py" "$RUN" | tee "$RUN/drops.txt"
[ "${PIPESTATUS[0]}" = 0 ] || bad "drop classifier failed"
u=$(awk '$1 == "unknown" {print $2}' "$RUN/drops.txt")
[ "$u" = 0 ] || bad "${u:-no} unknown drops, find the cause"
exit $rc
