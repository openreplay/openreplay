#!/bin/bash
# Stub test for reinstall.sh: sudo, k3s, kubectl, helm and git are stubs.
#  R1: with no image tar (published images), it installs and imports nothing
#  R2: with the image tar, it imports the tar
cd "$(dirname "$0")" || exit 1
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/src/scripts/helmcharts" "$T/work"
echo 'exit 0' >"$T/src/scripts/helmcharts/init.sh"
echo 'email: x' >"$T/src/scripts/helmcharts/clusterIssuer.yaml"
# sudo only records the command; nothing runs as root.
printf '#!/bin/bash\necho "$*" >>"%s/sudo.log"\n' "$T" >"$T/bin/sudo"
# kubectl: schema-fix.sh reads a secret key and value; the rest succeeds.
cat >"$T/bin/kubectl" <<'EOF'
#!/bin/bash
case "$*" in
  *'jsonpath={.data}'*) echo '{"p":"eA=="}' ;;
  *'jsonpath={.data.p}'*) echo 'eA==' ;;
esac
exit 0
EOF
for c in helm git ip curl pgrep; do printf '#!/bin/bash\nexit 0\n' >"$T/bin/$c"; done
chmod +x "$T"/bin/*
run() { PATH="$T/bin:$PATH" DOMAIN=or.example.com OR_SRC="$T/src" NP_WORK="$T/work" \
  bash reinstall.sh true >"$T/out" 2>&1; }
bad=0
: >"$T/sudo.log"
if run && grep -q REINSTALL_DONE "$T/out" && ! grep -q 'images import' "$T/sudo.log"; then
  echo "R1 PASS"; else echo "R1 FAIL"; tail -3 "$T/out"; bad=1; fi
: >"$T/sudo.log"; touch "$T/work/imgs-all.tar"
if run && grep -q "images import $T/work/imgs-all.tar" "$T/sudo.log"; then
  echo "R2 PASS"; else echo "R2 FAIL"; tail -3 "$T/out"; bad=1; fi
[ $bad = 0 ] && echo "TEST PASS" || { echo "TEST FAIL"; exit 1; }
