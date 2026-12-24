#!/usr/bin/env bash
# Tests for upgrade.sh — dependency-free bash harness.
# Run: bash upgrade_test.sh
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TEST_DIR/upgrade.sh"

fails=0
pass() { echo "PASS: $1"; }
fail() {
	echo "FAIL: $1"
	fails=$((fails + 1))
}

# --- Sandbox: run the script in an isolated CWD with stubbed side-effect cmds ---
# so sourcing it can never touch the real repo, docker, or network.
make_sandbox() {
	local root
	root="$(mktemp -d)"
	mkdir -p "$root/work" "$root/schema/db/init_dbs/postgresql" "$root/bin"
	for c in docker sudo envsubst; do
		printf '#!/usr/bin/env bash\nexit 0\n' >"$root/bin/$c"
		chmod +x "$root/bin/$c"
	done
	cp "$SCRIPT" "$root/work/upgrade.sh"
	echo "$root"
}

# --- T1: merge_envs must skip comment/blank/keyless lines so the merged
#         common.env stays sourceable, while carrying old secrets forward. ---
test_merge_sourceable() {
	local root; root="$(make_sandbox)"
	cat >"$root/work/old.env" <<'EOF'
COMMON_VERSION=v1.27.0
COMMON_PG_PASSWORD=secretpw
## DB versions

######################################
COMMON_S3_KEY=abc123
EOF
	cat >"$root/work/common.env" <<'EOF'
COMMON_VERSION=v1.28.0
COMMON_PG_PASSWORD=change_me
COMMON_S3_KEY=change_me
EOF

	(
		cd "$root/work" || exit 1
		export PATH="$root/bin:$PATH"
		original_env_file="old.env"
		new_env_file="./common.env"
		temp_env_file="$(mktemp)"
		# shellcheck disable=SC1091
		source ./upgrade.sh "old.env" >/dev/null 2>&1 || true
		merge_envs
	)

	local merged="$root/work/common.env" rc
	( set -a; source "$merged" ) >/dev/null 2>"$root/err"
	rc=$?
	if [[ $rc -eq 0 && ! -s "$root/err" ]]; then
		pass "merged common.env is sourceable (clean, no stderr)"
	else
		fail "merged common.env is sourceable (rc=$rc, err='$(tr '\n' ';' <"$root/err")')"
	fi
	grep -q '^COMMON_PG_PASSWORD=secretpw$' "$merged" && pass "old pg password carried forward" || fail "old pg password carried forward"
	grep -q '^COMMON_S3_KEY=abc123$' "$merged" && pass "old s3 key carried forward" || fail "old s3 key carried forward"
	grep -Eq '^[[:space:]]*=' "$merged" && fail "no keyless (=) junk line appended" || pass "no keyless (=) junk line appended"

	rm -rf "$root"
}

# --- T2: migration docker network must match the compose project network name. ---
test_network_name() {
	grep -q 'docker-compose_openreplay-net' "$SCRIPT" && pass "correct migration network name" || fail "correct migration network name"
	if grep -q 'opereplay' "$SCRIPT"; then fail "no 'opereplay' typo"; else pass "no 'opereplay' typo"; fi
}

# --- T3: launch must use the docker compose v2 plugin, not legacy docker-compose. ---
test_compose_v2() {
	grep -q 'docker compose up' "$SCRIPT" && pass "uses 'docker compose' (v2)" || fail "uses 'docker compose' (v2)"
	if grep -Eq 'docker-compose up' "$SCRIPT"; then fail "no legacy 'docker-compose up'"; else pass "no legacy 'docker-compose up'"; fi
}

# Release-owned version pins must come from the target template; user settings
# still come from the existing installation.
test_merge_release_versions() {
	local root; root="$(make_sandbox)"
	cat >"$root/work/old.env" <<'EOF'
COMMON_VERSION=v1.27.0
API_VERSION=v1.27.6
FRONTEND_VERSION=v1.27.17
CHALICE_VERSION=v1.27.14
DB_VERSION=v1.27.3
POSTGRES_VERSION=16
REDIS_VERSION=7
MINIO_VERSION=old-minio
CLICKHOUSE_VERSION=old-clickhouse
RETIRED_SERVICE_VERSION=old-retired
COMMON_PG_PASSWORD=existing-password
COMMON_DOMAIN_NAME=replay.example.test
COMMON_JWT_SECRET=existing-secret-0123456789abcdef
CUSTOM_SETTING=preserved
EOF
	cat >"$root/work/common.env" <<'EOF'
COMMON_VERSION=v1.28.0
API_VERSION=v1.28.0
FRONTEND_VERSION=v1.28.0
CHALICE_VERSION=v1.28.0
DB_VERSION=v1.28.0
POSTGRES_VERSION=17
REDIS_VERSION=8
MINIO_VERSION=new-minio
CLICKHOUSE_VERSION=new-clickhouse
NEW_SERVICE_VERSION=new-service
COMMON_PG_PASSWORD=change_me
COMMON_DOMAIN_NAME=change_me
COMMON_JWT_SECRET=change_me
EOF
	cp "$root/work/common.env" "$root/target.env"
	(
		cd "$root/work" || exit 1
		export PATH="$root/bin:$PATH"
		source ./upgrade.sh "old.env" >/dev/null 2>&1
		printf '%s\n' "$original_version" >"$root/original-version"
		printf '%s\n' "$pgpassword" >"$root/pg-password"
	)
	local merged="$root/work/common.env" expected
	while IFS= read -r expected; do
		grep -Fxq "$expected" "$merged" && pass "target $expected retained" || fail "target $expected retained"
	done < <(grep '_VERSION=' "$root/target.env")
	if grep -q '^RETIRED_SERVICE_VERSION=' "$merged"; then
		fail "retired service pin is not reintroduced"
	else
		pass "retired service pin is not reintroduced"
	fi
	for expected in COMMON_PG_PASSWORD=existing-password COMMON_DOMAIN_NAME=replay.example.test COMMON_JWT_SECRET=existing-secret-0123456789abcdef CUSTOM_SETTING=preserved; do
		grep -Fxq "$expected" "$merged" && pass "$expected carried forward" || fail "$expected carried forward"
	done
	grep -Fxq 'v1.27.0' "$root/original-version" && pass "migration uses original release" || fail "migration uses original release"
	grep -Fxq 'existing-password' "$root/pg-password" && pass "migration uses existing password" || fail "migration uses existing password"
	rm -rf "$root"
}

# Fresh installs: chalice must get the MCP secret from common.env, whose
# change_me_ placeholder install.sh replaces with a random value.
test_mcp_secret_wired() {
	grep -Eq '^COMMON_JWT_MCP_SECRET=change_me_' "$TEST_DIR/common.env" && pass "common.env has MCP secret placeholder" || fail "common.env has MCP secret placeholder"
	grep -Fxq 'JWT_MCP_SECRET="${COMMON_JWT_MCP_SECRET}"' "$TEST_DIR/docker-envs/chalice.env" && pass "chalice.env sets JWT_MCP_SECRET" || fail "chalice.env sets JWT_MCP_SECRET"
}

# Upgrades: secrets new in the target template must not stay as public
# change_me_ placeholders; existing secrets must be kept.
test_upgrade_generates_new_secrets() {
	local root; root="$(make_sandbox)"
	cat >"$root/work/old.env" <<'EOF'
COMMON_VERSION=v1.27.0
COMMON_JWT_SECRET=existing-secret-0123456789abcdef
EOF
	cat >"$root/work/common.env" <<'EOF'
COMMON_VERSION=v1.28.0
COMMON_JWT_SECRET=change_me_jwt
COMMON_JWT_MCP_SECRET=change_me_jwt_mcp
EOF
	(
		cd "$root/work" || exit 1
		export PATH="$root/bin:$PATH"
		source ./upgrade.sh "old.env" >/dev/null 2>&1
	)
	local merged="$root/work/common.env"
	if grep -q 'change_me_' "$merged"; then fail "no change_me_ placeholder left"; else pass "no change_me_ placeholder left"; fi
	grep -Eq '^COMMON_JWT_MCP_SECRET=[0-9a-f]{128}[0-9a-f]{128}$' "$merged" && pass "MCP secret generated, 256 chars" || fail "MCP secret generated, 256 chars"
	grep -Fxq 'COMMON_JWT_SECRET=existing-secret-0123456789abcdef' "$merged" && pass "existing secret kept" || fail "existing secret kept"
	rm -rf "$root"
}

# --- JWT key rotation (OR-4197) ---
# Chalice will refuse JWT keys with fewer than 30 characters. Old installs
# have 20-char keys, and merge_envs keeps them. After upgrade.sh, each of
# the 6 JWT keys must have 30 or more characters, else the upgrade stops
# before migrate and before docker compose up.
JWT_KEYS=(COMMON_JWT_SECRET COMMON_JWT_SPOT_SECRET COMMON_JWT_REFRESH_SECRET
	COMMON_JWT_SPOT_REFRESH_SECRET COMMON_JWT_MCP_SECRET COMMON_ASSIST_JWT_SECRET)

# rep <char> <count>: the char <count> times.
rep() { local s; printf -v s '%*s' "$2" ''; printf '%s' "${s// /$1}"; }

# Sandbox whose docker and sudo stubs log each call to $root/calls.
# Schema 1.29.0 makes migrate call docker on an upgrade from v1.28.0.
make_rotation_sandbox() {
	local root c; root="$(make_sandbox)"
	mkdir -p "$root/schema/db/init_dbs/postgresql/1.29.0"
	for c in docker sudo; do
		cat >"$root/bin/$c" <<EOF
#!/usr/bin/env bash
echo "$c \$*" >>"$root/calls"
EOF
	done
	cat >"$root/work/common.env" <<'EOF'
COMMON_VERSION=v1.29.0
COMMON_JWT_SECRET=change_me_jwt
COMMON_JWT_SPOT_SECRET=change_me_jwt_spot
COMMON_JWT_REFRESH_SECRET=change_me_jwt_refresh
COMMON_JWT_SPOT_REFRESH_SECRET=change_me_jwt_spot_refresh
COMMON_JWT_MCP_SECRET=change_me_jwt_mcp
COMMON_TOKEN_SECRET=change_me_token_secret
COMMON_PG_PASSWORD=change_me_pg_password
COMMON_ASSIST_JWT_SECRET=change_me_assist_jwt_secret
COMMON_ASSIST_KEY=change_me_assist_key
EOF
	cp "$root/work/common.env" "$root/template.env"
	echo "$root"
}

# Old v1.28 install: every key has 20 chars (openssl rand -hex 10).
write_old_env() {
	cat >"$1" <<EOF
COMMON_VERSION=v1.28.0
COMMON_JWT_SECRET=$(rep 1 20)
COMMON_JWT_SPOT_SECRET=$(rep 2 20)
COMMON_JWT_REFRESH_SECRET=$(rep 3 20)
COMMON_JWT_SPOT_REFRESH_SECRET=$(rep 4 20)
COMMON_JWT_MCP_SECRET=$(rep 5 20)
COMMON_TOKEN_SECRET=$(rep 8 20)
COMMON_PG_PASSWORD=pw
COMMON_ASSIST_JWT_SECRET=$(rep 6 20)
COMMON_ASSIST_KEY=$(rep 7 20)
EOF
}

# run_upgrade <root> <old env name>: output to $root/out, returns the exit code.
run_upgrade() {
	(
		cd "$1/work" || exit 1
		export PATH="$1/bin:$PATH"
		source ./upgrade.sh "$2"
	) >"$1/out" 2>&1
}

line_of() { grep "^$1=" "$2"; }

test_rotate_short_jwt_keys() {
	local root rc key line seen="" old new
	root="$(make_rotation_sandbox)"
	write_old_env "$root/work/old.env"
	run_upgrade "$root" old.env; rc=$?
	local merged="$root/work/common.env"
	[[ $rc -eq 0 ]] && pass "rotate: upgrade exits 0" || fail "rotate: upgrade exits 0 (rc=$rc)"
	for key in "${JWT_KEYS[@]}"; do
		line="$(line_of "$key" "$merged")"
		[[ $line =~ ^$key=[0-9a-f]{128}$ ]] && pass "rotate: $key has 128 hex chars" || fail "rotate: $key has 128 hex chars"
		seen+="${line#*=}"$'\n'
	done
	[[ $(sort -u <<<"$seen" | grep -c .) -eq 6 ]] && pass "rotate: 6 different values" || fail "rotate: 6 different values"
	grep -Fxq "COMMON_ASSIST_KEY=$(rep 7 20)" "$merged" && pass "rotate: ASSIST_KEY kept" || fail "rotate: ASSIST_KEY kept"
	grep -Fxq "COMMON_TOKEN_SECRET=$(rep 8 20)" "$merged" && pass "rotate: TOKEN_SECRET kept" || fail "rotate: TOKEN_SECRET kept"
	grep -Fxq "COMMON_PG_PASSWORD=pw" "$merged" && pass "rotate: PG password kept" || fail "rotate: PG password kept"
	[[ $(grep -c 'log in again' "$root/out") -eq 1 ]] && pass "rotate: log-in warning shows 1 time" || fail "rotate: log-in warning shows 1 time"
	grep -q 'COMMON_JWT_SECRET, it had 20 characters' "$root/out" && pass "rotate: tells the old length" || fail "rotate: tells the old length"
	for old in 1 2 3 4 5 6; do
		grep -Fq "$(rep "$old" 20)" "$root/out" && fail "rotate: old value $old not printed"
	done
	while IFS= read -r new; do
		[[ -n $new ]] && grep -Fq "$new" "$root/out" && fail "rotate: new value not printed"
	done <<<"$seen"
	grep -q '^docker run .*1\.29\.0' "$root/calls" && pass "rotate: migrate runs" || fail "rotate: migrate runs"
	grep -Fxq 'sudo -E docker compose up -d' "$root/calls" && pass "rotate: compose up runs" || fail "rotate: compose up runs"
	compgen -G "$root/work/common.env.*" >/dev/null && fail "rotate: no temp file left" || pass "rotate: no temp file left"

	# A rerun with the rotated env rotates nothing. Keep the reference
	# outside work/: upgrade.sh runs envsubst on each *.env there.
	cp "$merged" "$root/rotated.env"
	cp "$merged" "$root/work/rotated.env"
	cp "$root/template.env" "$merged"
	run_upgrade "$root" rotated.env; rc=$?
	[[ $rc -eq 0 ]] && pass "rerun: exits 0" || fail "rerun: exits 0 (rc=$rc)"
	for key in "${JWT_KEYS[@]}"; do
		[[ $(line_of "$key" "$merged") == "$(line_of "$key" "$root/rotated.env")" ]] && pass "rerun: $key kept" || fail "rerun: $key kept"
	done
	grep -q 'log in again' "$root/out" && fail "rerun: no log-in warning" || pass "rerun: no log-in warning"
	rm -rf "$root"
}

# 29 chars rotate, 30 stay. Quotes do not count. Empty rotates.
# A key new in the template gets 256 chars from generate_new_secrets.
test_rotate_boundaries() {
	local root rc merged
	root="$(make_rotation_sandbox)"
	cat >"$root/work/old.env" <<EOF
COMMON_VERSION=v1.28.0
COMMON_JWT_SECRET=$(rep a 29)
COMMON_JWT_SPOT_SECRET=$(rep b 30)
COMMON_JWT_REFRESH_SECRET="$(rep c 29)"
COMMON_JWT_SPOT_REFRESH_SECRET="$(rep d 30)"
COMMON_TOKEN_SECRET=$(rep 8 20)
COMMON_PG_PASSWORD=pw
COMMON_ASSIST_JWT_SECRET=
COMMON_ASSIST_KEY=$(rep 7 20)
EOF
	run_upgrade "$root" old.env; rc=$?
	merged="$root/work/common.env"
	[[ $rc -eq 0 ]] && pass "bounds: upgrade exits 0" || fail "bounds: upgrade exits 0 (rc=$rc)"
	[[ $(line_of COMMON_JWT_SECRET "$merged") =~ ^COMMON_JWT_SECRET=[0-9a-f]{128}$ ]] && pass "bounds: 29 chars rotate" || fail "bounds: 29 chars rotate"
	grep -Fxq "COMMON_JWT_SPOT_SECRET=$(rep b 30)" "$merged" && pass "bounds: 30 chars stay" || fail "bounds: 30 chars stay"
	[[ $(line_of COMMON_JWT_REFRESH_SECRET "$merged") =~ ^COMMON_JWT_REFRESH_SECRET=[0-9a-f]{128}$ ]] && pass "bounds: quoted 29 chars rotate" || fail "bounds: quoted 29 chars rotate"
	grep -Fxq "COMMON_JWT_SPOT_REFRESH_SECRET=\"$(rep d 30)\"" "$merged" && pass "bounds: quoted 30 chars stay" || fail "bounds: quoted 30 chars stay"
	[[ $(line_of COMMON_ASSIST_JWT_SECRET "$merged") =~ ^COMMON_ASSIST_JWT_SECRET=[0-9a-f]{128}$ ]] && pass "bounds: empty rotates" || fail "bounds: empty rotates"
	[[ $(line_of COMMON_JWT_MCP_SECRET "$merged") =~ ^COMMON_JWT_MCP_SECRET=[0-9a-f]{256}$ ]] && pass "bounds: new template key has 256 chars" || fail "bounds: new template key has 256 chars"
	rm -rf "$root"
}

# v1.28 install.sh replaced change_me_jwt inside the other placeholders, so
# 4 keys are COMMON_JWT_SECRET plus a fixed suffix. They rotate, also at
# 30 chars or more. A user key with such a suffix stays.
test_rotate_derived_keys() {
	local root rc merged key r
	root="$(make_rotation_sandbox)"
	r=0123456789abcdef0123
	cat >"$root/work/old.env" <<EOF
COMMON_VERSION=v1.28.0
COMMON_JWT_SECRET=${r}_refresh_set_by_the_user
COMMON_JWT_SPOT_SECRET=${r}_spot
COMMON_JWT_REFRESH_SECRET=${r}_refresh
COMMON_JWT_SPOT_REFRESH_SECRET=${r}_spot_refresh
COMMON_JWT_MCP_SECRET=my-own-secret-value-with-30-chars_mcp
COMMON_TOKEN_SECRET=$(rep 8 20)
COMMON_PG_PASSWORD=pw
COMMON_ASSIST_JWT_SECRET="${r}_spot_refresh"
COMMON_ASSIST_KEY=$(rep 7 20)
EOF
	run_upgrade "$root" old.env; rc=$?
	merged="$root/work/common.env"
	[[ $rc -eq 0 ]] && pass "derived: upgrade exits 0" || fail "derived: upgrade exits 0 (rc=$rc)"
	for key in COMMON_JWT_SPOT_SECRET COMMON_JWT_REFRESH_SECRET COMMON_JWT_SPOT_REFRESH_SECRET COMMON_ASSIST_JWT_SECRET; do
		[[ $(line_of "$key" "$merged") =~ ^$key=[0-9a-f]{128}$ ]] && pass "derived: $key rotates" || fail "derived: $key rotates"
	done
	grep -q 'COMMON_JWT_SPOT_REFRESH_SECRET, it was made from the old COMMON_JWT_SECRET' "$root/out" && pass "derived: tells why" || fail "derived: tells why"
	grep -Fxq "COMMON_JWT_SECRET=${r}_refresh_set_by_the_user" "$merged" && pass "derived: suffix with more text stays" || fail "derived: suffix with more text stays"
	grep -Fxq 'COMMON_JWT_MCP_SECRET=my-own-secret-value-with-30-chars_mcp' "$merged" && pass "derived: user key with suffix stays" || fail "derived: user key with suffix stays"
	rm -rf "$root"

	# A write that does nothing must also stop on a derived key.
	root="$(make_rotation_sandbox)"
	printf '#!/usr/bin/env bash\n%s\n' '[[ $1 == *common.env.* ]] && { rm -f "$1"; exit 0; }; exec /usr/bin/mv "$@"' >"$root/bin/mv"
	chmod +x "$root/bin/mv"
	cat >"$root/work/old.env" <<EOF
COMMON_VERSION=v1.28.0
COMMON_JWT_SECRET=$(rep 1 40)
COMMON_JWT_SPOT_SECRET=$(rep 2 40)
COMMON_JWT_REFRESH_SECRET=$(rep 3 40)
COMMON_JWT_SPOT_REFRESH_SECRET=${r}_spot_refresh
COMMON_JWT_MCP_SECRET=$(rep 5 40)
COMMON_TOKEN_SECRET=$(rep 8 20)
COMMON_PG_PASSWORD=pw
COMMON_ASSIST_JWT_SECRET=$(rep 6 40)
COMMON_ASSIST_KEY=$(rep 7 20)
EOF
	run_upgrade "$root" old.env; rc=$?
	[[ $rc -ne 0 ]] && pass "derived no-op: upgrade exits non-zero" || fail "derived no-op: upgrade exits non-zero"
	[[ ! -s "$root/calls" ]] && pass "derived no-op: no docker call" || fail "derived no-op: no docker call"
	grep -q 'COMMON_JWT_SPOT_REFRESH_SECRET did not change: it was made from' "$root/out" && pass "derived no-op: tells why" || fail "derived no-op: tells why"
	rm -rf "$root"
}

# fail_closed <name> <stub cmd> <stub body> <expected message>: a broken
# write must stop the upgrade before migrate and compose up, keep the old
# keys and leave no temp file.
fail_closed() {
	local name="$1" root rc key
	root="$(make_rotation_sandbox)"
	printf '#!/usr/bin/env bash\n%s\n' "$3" >"$root/bin/$2"
	chmod +x "$root/bin/$2"
	write_old_env "$root/work/old.env"
	run_upgrade "$root" old.env; rc=$?
	[[ $rc -ne 0 ]] && pass "$name: upgrade exits non-zero" || fail "$name: upgrade exits non-zero"
	[[ ! -s "$root/calls" ]] && pass "$name: no docker call" || fail "$name: no docker call ($(tr '\n' ';' <"$root/calls"))"
	grep -Fxq "COMMON_JWT_SECRET=$(rep 1 20)" "$root/work/common.env" && pass "$name: key not changed" || fail "$name: key not changed"
	grep -q "$4" "$root/out" && pass "$name: tells why" || fail "$name: tells why"
	[[ $(grep -c '\[ERROR\]' "$root/out") -eq 1 ]] && pass "$name: stops at the first error" || fail "$name: stops at the first error"
	grep -q 'old.env' "$root/out" && pass "$name: names the old env" || fail "$name: names the old env"
	compgen -G "$root/work/common.env.*" >/dev/null && fail "$name: no temp file left" || pass "$name: no temp file left"
	rm -rf "$root"
}

test_rotate_fail_closed() {
	fail_closed "openssl fails" openssl 'exit 1' 'Cannot write a new COMMON_JWT_SECRET'
	fail_closed "openssl short" openssl 'echo abc' 'Cannot write a new COMMON_JWT_SECRET'
	# mv is also used by merge_envs: break it only for the rotation temp file.
	fail_closed "mv fails" mv '[[ $1 == *common.env.* ]] && exit 1; exec /usr/bin/mv "$@"' 'Cannot write a new COMMON_JWT_SECRET'
	# A write that returns 0 and does nothing: the final check must stop it.
	fail_closed "mv no-op" mv '[[ $1 == *common.env.* ]] && { rm -f "$1"; exit 0; }; exec /usr/bin/mv "$@"' 'COMMON_JWT_SECRET did not change: it had 20 characters'
}

test_merge_sourceable
test_merge_release_versions
test_mcp_secret_wired
test_upgrade_generates_new_secrets
test_rotate_short_jwt_keys
test_rotate_boundaries
test_rotate_derived_keys
test_rotate_fail_closed
test_network_name
test_compose_v2

echo "------"
if [[ $fails -gt 0 ]]; then
	echo "$fails assertion(s) FAILED"
	exit 1
fi
echo "all tests passed"
