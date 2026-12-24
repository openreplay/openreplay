#!/bin/bash
# Stub test for probe.sh. kubectl is a stub and every nc connection opens,
# as on a cluster with no policy.
#  P1: no NetworkPolicy in the cluster (baseline): all probes pass
#  P2: policies in the cluster: the deny probes fail, because flows are open
#  P3: kubectl cannot list policies: probe.sh fails, it does not guess
cd "$(dirname "$0")" || exit 1
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
cat >"$T/bin/kubectl" <<EOF
#!/bin/bash
case "\$*" in
  *'get netpol'*) [ -f "$T/broken" ] && exit 1; [ -f "$T/np" ] && echo "db databases-postgresql" ;;
  *'get pod'*'-o json'*) echo '{"items":[]}' ;;
esac
exit 0
EOF
printf '#!/bin/bash\nexit 0\n' >"$T/bin/sleep"
chmod +x "$T"/bin/*
run() { PATH="$T/bin:$PATH" bash probe.sh >"$T/out" 2>&1; }
bad=0
if run; then echo "P1 PASS"; else echo "P1 FAIL"; grep FAIL "$T/out" | head -3; bad=1; fi
touch "$T/np"
if ! run && grep -q '^FAIL: frontend -> postgresql' "$T/out"; then echo "P2 PASS"
else echo "P2 FAIL"; tail -3 "$T/out"; bad=1; fi
touch "$T/broken"
if ! run && ! grep -q '^PASS' "$T/out"; then echo "P3 PASS"; else echo "P3 FAIL"; tail -3 "$T/out"; bad=1; fi
if [ $bad = 0 ]; then echo "TEST PASS"; else echo "TEST FAIL"; exit 1; fi
