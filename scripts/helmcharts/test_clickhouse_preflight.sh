#!/usr/bin/env bash
# Exercise the init container's actual shell code without a cluster.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
guard=$(awk '
    /- name: clickhouse-check$/ { check=1 }
    check && /^        volumeMounts:/ { exit }
    check && /^          - \|$/ { script=1; next }
    script { print }
' "$here/openreplay/templates/job.yaml")
[[ "$guard" == *"SELECT version()"* ]]

function clickhouse-client() { echo "$CH_TEST_VERSION"; }
export -f clickhouse-client
check() {
    local status=0
    CH_PASSWORD=stub CH_TEST_VERSION="$1" bash -c "$guard" >/dev/null || status=$?
    if [[ "$status" != "$2" ]]; then
        echo "FAIL: ClickHouse $1: expected exit $2, got $status"
        exit 1
    fi
}

check 26.3.55.2 101
check 26.8.1 101
check 26.9.1 0
check 26.10.13.11 0
check 27.1.1 0
check 28.1.1 101
echo 'PASS: ClickHouse migration preflight'
