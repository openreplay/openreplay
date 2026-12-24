#!/usr/bin/env bash
# shellcheck disable=SC2016 # ${COMMON_*} must stay literal
# Tests for the compose render: hacks/vars.yaml must replace every
# {{ randAlphaNum }} placeholder with a ${COMMON_*} variable.
# Writes only to a temp dir. Run: bash render_test.sh
set -uo pipefail

HACKS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELM_DIR="$HACKS/../../helmcharts"
COMMON_ENV="$HACKS/../common.env"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fails=0
pass() { echo "PASS: $1"; }
fail() {
	echo "FAIL: $1"
	fails=$((fails + 1))
}

helm template op "$HELM_DIR/openreplay" -n app \
	-f "$HELM_DIR/vars.yaml" -f "$HACKS/vars.yaml" >"$TMP/out.yaml" 2>"$TMP/err.txt"
helm_rc=$?

secret() {
	yq "select(.kind == \"Secret\" and .metadata.name == \"or-secrets\") | .data.\"$1\"" \
		"$TMP/out.yaml" | base64 -d
}

# T1: the vars guard must not fail on randAlphaNum placeholders.
if [ "$helm_rc" -eq 0 ] && ! grep -q randAlphaNum "$TMP/out.yaml"; then
	pass "helm render has no randAlphaNum"
else
	fail "helm render failed or has randAlphaNum: $(head -c 300 "$TMP/err.txt")"
fi

# T2: apps get the ClickHouse password from common.env.
got="$(secret clickhouse-password 2>/dev/null)"
if [ "$got" = '${COMMON_CH_PASSWORD}' ]; then
	pass "clickhouse-password is \${COMMON_CH_PASSWORD}"
else
	fail "clickhouse-password is '$got'"
fi

# T3: the MCP JWT secret comes from common.env.
got="$(secret jwt-mcp-secret 2>/dev/null)"
if [ "$got" = '${COMMON_JWT_MCP_SECRET}' ]; then
	pass "jwt-mcp-secret is \${COMMON_JWT_MCP_SECRET}"
else
	fail "jwt-mcp-secret is '$got'"
fi

# T4: the ClickHouse container uses the same password as the apps.
FILES=x templater -i "$HACKS/tpls/docker-compose.tpl" \
	-f "$HELM_DIR/vars.yaml" -f "$HACKS/vars.yaml" >"$TMP/compose.yaml" 2>/dev/null
got="$(yq '.services.clickhouse.environment.CLICKHOUSE_PASSWORD' "$TMP/compose.yaml")"
if [ "$got" = '${COMMON_CH_PASSWORD}' ]; then
	pass "clickhouse container password is \${COMMON_CH_PASSWORD}"
else
	fail "clickhouse container password is '$got'"
fi

# T5: install.sh and upgrade.sh randomize change_me_* tokens.
if grep -qx 'COMMON_CH_PASSWORD=change_me_ch_password' "$COMMON_ENV"; then
	pass "common.env has COMMON_CH_PASSWORD placeholder"
else
	fail "common.env has no COMMON_CH_PASSWORD=change_me_ch_password"
fi

# T6: install.sh, upgrade.sh and run.sh source common.env, so each key
#     must be a valid shell name (no "-").
bad="$(grep -vE '^[[:space:]]*(#|$)' "$COMMON_ENV" | grep -vE '^[A-Za-z_][A-Za-z0-9_]*=')"
if [ -z "$bad" ]; then
	pass "common.env keys are valid shell names"
else
	fail "common.env has keys that are not valid: $bad"
fi

# T7: each image version that docker-compose.yaml uses is in common.env.
missing="$(grep -oE '\$\{[A-Za-z0-9_]+_VERSION\}' "$HACKS/../docker-compose.yaml" |
	tr -d '${}' | sort -u | while read -r v; do
		grep -q "^$v=" "$COMMON_ENV" || echo "$v"
	done)"
if [ -z "$missing" ]; then
	pass "common.env has each *_VERSION that docker-compose.yaml uses"
else
	fail "common.env has no value for: $missing"
fi

# T8: process-secrets.sh copies each secretKeyRef value from or-secrets.
#     An optional key that or-secrets does not have stays unset: else
#     "null" goes through base64 -d and the env gets 3 junk bytes.
mkdir -p "$TMP/ps/yamls"
cat >"$TMP/ps/yamls/or-secrets.yaml" <<EOF
kind: Secret
data:
  jwt-secret: $(printf 'present-value' | base64)
EOF
cat >"$TMP/ps/yamls/chalice-openreplay.yaml" <<'EOF'
spec:
  template:
    spec:
      containers:
        - env:
            - name: KEEP
              value: "1"
            - name: JWT_SECRET
              valueFrom:
                secretKeyRef:
                  name: or-secrets
                  key: jwt-secret
            - name: SCIM_ACCESS_SECRET_KEY
              valueFrom:
                secretKeyRef:
                  name: or-secrets
                  key: scim-access-secret-key
                  optional: true
EOF
(cd "$TMP/ps" && bash "$HACKS/process-secrets.sh") >/dev/null 2>&1
envs="$(yq '.spec.template.spec.containers[0].env[] | .name + "=" + (.value // "<none>")' "$TMP/ps/yamls/chalice-openreplay.yaml")"
if grep -qx 'JWT_SECRET=present-value' <<<"$envs"; then
	pass "process-secrets copies a present secret"
else
	fail "process-secrets copies a present secret: $(tr '\n' ';' <<<"$envs")"
fi
if grep -q '^SCIM_ACCESS_SECRET_KEY=' <<<"$envs"; then
	fail "process-secrets drops an absent optional secret: $(grep SCIM <<<"$envs" | LC_ALL=C od -c | head -2 | tr '\n' ' ')"
else
	pass "process-secrets drops an absent optional secret"
fi
if grep -qx 'KEEP=1' <<<"$envs"; then
	pass "process-secrets keeps plain values"
else
	fail "process-secrets keeps plain values"
fi

# T9: chalice refuses SCIM and JWT keys with fewer than 30 characters, so
#     no env file may carry junk bytes such as a decoded "null".
bad="$(LC_ALL=C grep -lP '[^\x00-\x7F]' "$HACKS"/../docker-envs/*.env)"
if [ -z "$bad" ]; then
	pass "docker-envs have only ASCII"
else
	fail "docker-envs have non-ASCII bytes: $bad"
fi

echo
if [ "$fails" -eq 0 ]; then
	echo "ALL PASS"
else
	echo "$fails FAILED"
	exit 1
fi
