#!/bin/bash
# Stub test for np-run.sh. e2e.sh always passes; sudo, kubectl and sleep are
# stubs. Only the drop evidence changes.
#  N1: good capture, only known drops: the run passes
#  N2: tcpdump cannot capture: the run fails
#  N3: the NFLOG parser fails: the run fails
#  N4: the capture has unknown drops: the run fails
HERE=$(cd "$(dirname "$0")" && pwd)
FIX=$HERE/fixture
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/suite"
cp "$HERE"/{np-run.sh,nflog-prefix.py,np-classify.py} "$T/suite/"
printf '#!/bin/bash\necho "== summary"\necho "E2E ALL PASS"\n' >"$T/suite/e2e.sh"
cat >"$T/bin/sudo" <<EOF
#!/bin/bash
case "\$*" in
  *tcpdump*)
    [ -f "$T/cap-fail" ] && { echo "tcpdump: nflog:100: No such device" >&2; exit 1; }
    while [ \$# -gt 0 ]; do [ "\$1" = -w ] && cp "$FIX/prefix.pcap" "\$2"; shift; done ;;
  *nflog-prefix.py*)
    [ -f "$T/parse-fail" ] && exit 1
    if [ -f "$T/unknown" ]; then cat "$FIX/nflog.txt"; else "\$@"; fi ;;
esac
EOF
printf '#!/bin/bash\nexit 0\n' >"$T/bin/kubectl"
printf '#!/bin/bash\nexec /usr/bin/sleep 0.1\n' >"$T/bin/sleep"
chmod +x "$T"/bin/*
run() { rm -rf "${T:?}/run"; PATH="$T/bin:$PATH" NP_WORK="$T" bash "$T/suite/np-run.sh" "$T/run" >"$T/out" 2>&1; }
bad=0
check() { # code want(pass|fail)
  local got=fail; run && got=pass
  if [ "$got" = "$2" ]; then echo "$1 PASS"; else echo "$1 FAIL (run $got, want $2)"; tail -4 "$T/out"; bad=1; fi
}
check N1 pass; grep -q "^policy-miss 8$" "$T/out" || { echo "N1 FAIL: pcap not parsed"; bad=1; }
touch "$T/cap-fail"; check N2 fail; rm "$T/cap-fail"
touch "$T/parse-fail"; check N3 fail; rm "$T/parse-fail"
touch "$T/unknown"; check N4 fail; rm "$T/unknown"
if [ $bad = 0 ]; then echo "TEST PASS"; else echo "TEST FAIL"; exit 1; fi
