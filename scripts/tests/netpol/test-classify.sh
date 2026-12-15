#!/bin/bash
# Fixture test for np-classify.py: one case per category.
cd "$(dirname "$0")/fixture"
got=$(python3 ../np-classify.py . 2>&1 | grep -E '^(probe|metadata|startup|unknown|policy-miss|UNKNOWN|MISS) ')
if diff <(echo "$got") expected.txt; then echo "TEST PASS"; else echo "TEST FAIL"; exit 1; fi
