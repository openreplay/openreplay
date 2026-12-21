#!/usr/bin/env bash
# Exercise the Helm dispatcher without running SQL.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sed "s|/opt/openreplay/openreplay|$work|g" "$here/openreplay/files/dbops.sh" >"$work/dbops.sh"
mkdir -p "$work/scripts/schema/db/init_dbs/postgresql"/{create,1.9.0,1.10.0,1.28.0,2.0.0}
printf '%s\n' 'echo "$*" >called' >"$work/postgresql.sh"

check() {
    rm -f "$work/called"
    OPENREPLAY_VERSION="$1" PREVIOUS_APP_VERSION="$2" CHART_APP_VERSION=v2.0.0 \
        bash "$work/dbops.sh" true postgresql >"$work/log" 2>&1
    actual=$(cat "$work/called" 2>/dev/null || true)
    if [[ "$actual" != "$3" ]]; then
        echo "FAIL: installed=$1 fallback=$2: expected '$3', got '$actual'"
        exit 1
    fi
}

check v1.28.0 v1.9.0 'migrate 2.0.0'
check '' 1.28.0 'migrate 2.0.0'
check 1.9.0 '' 'migrate 1.10.0,1.28.0,2.0.0'
check '' v1.27.1 'migrate 1.28.0,2.0.0'
check v2.0.0 v1.28.0 ''
echo 'PASS: Helm migration version selection'
