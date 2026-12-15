#!/bin/bash
# Fixture test for nflog-prefix.py: a real k3s NFLOG pcap (F34 run).
cd "$(dirname "$0")/fixture"
got=$(python3 ../nflog-prefix.py prefix.pcap | awk -F'|' '{print $2}' | sort | uniq -c | sed 's/^ *//')
want="8 DROP by policy app/openreplay-sourcemapreader"
if [ "$got" = "$want" ]; then echo "TEST PASS"; else echo "TEST FAIL: $got"; exit 1; fi
