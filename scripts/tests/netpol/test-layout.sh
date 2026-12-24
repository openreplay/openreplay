#!/bin/bash
# The suite runs from any directory and has no test box details in it.
#  L1: no fixed IP or nip.io domain in the code
#  L2: no fixed /tmp/np path (work dir comes from NP_WORK)
#  L3: scripts that need the domain stop at once when DOMAIN is not set
#  L4: e2e.sh downloads the Chromium that its playwright version needs on
#      each run (npm ci installs only the library), and the README tells
#      how to install the system libraries of Chromium
cd "$(dirname "$0")"
bad=0
files=$(ls *.sh *.py web/*.mjs | grep -v '^test-')
if grep -nE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+\.nip\.io|163\.172\.' $files; then echo "L1 FAIL"; bad=1; else echo "L1 PASS"; fi
if grep -n '/tmp/np' $files | grep -v 'NP_WORK:-/tmp/np'; then echo "L2 FAIL"; bad=1; else echo "L2 PASS"; fi
for s in e2e.sh probe-guard.sh reinstall.sh; do
  out=$(env -u DOMAIN PATH=/nonexistent:/usr/bin:/bin timeout 5 bash $s true 2>&1); rc=$?
  if [ $rc -ne 0 ] && grep -q DOMAIN <<<"$out"; then echo "L3 PASS $s"; else echo "L3 FAIL $s (rc=$rc)"; bad=1; fi
done
if grep -qE '^\(cd \$W && npx playwright install chromium' e2e.sh &&
  grep -q 'playwright install-deps chromium' README.md; then echo "L4 PASS"
else echo "L4 FAIL: no Chromium install step"; bad=1; fi
[ $bad = 0 ] && echo "TEST PASS" || { echo "TEST FAIL"; exit 1; }
