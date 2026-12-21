#!/bin/bash

set -x
cd $(dirname $0)

is_migrate=$1

# Check if the openreplay version is set.
# This will take precedence over the .Values.fromVersion variable
# Because its created by installation programatically.
if [[ -n $OPENREPLAY_VERSION ]]; then
    is_migrate=true
    PREVIOUS_APP_VERSION=$OPENREPLAY_VERSION
    echo "$OPENREPLAY_VERSION set"
fi

if [[ $FORCE_MIGRATION == "true" ]]; then
    is_migrate=true
fi

# Passed from env
# PREVIOUS_APP_VERSION
# CHART_APP_VERSION
PREVIOUS_APP_VERSION=${PREVIOUS_APP_VERSION#v}
CHART_APP_VERSION=${CHART_APP_VERSION#v}

function migration() {
    ls -la /opt/openreplay/openreplay
    db=$1

    # Checking if previous app version is set.
    if [[ $PREVIOUS_APP_VERSION == "" ]]; then
        echo "Previous app version to be migrated is not set. Rerun using --set fromVersion=v1.3.5"
        exit 100
    fi

    if [[ $FORCE_MIGRATION == "true" ]]; then
        echo "Forcing db migration from $PREVIOUS_APP_VERSION to $CHART_APP_VERSION"
    # This is a special case where we force upgrade frontend
    elif [[ $UPGRADE_FRONTENT == "true" ]]; then
        echo "[WARN] Skipping regular upgrdades. Forcing frontend upgrade."
        /bin/bash minio.sh migrate
        exit 0
    elif [[ $PREVIOUS_APP_VERSION == $CHART_APP_VERSION ]]; then
        echo "No application version change. Not upgrading."
        exit 0
    fi

    # Checking migration versions
    cd /opt/openreplay/openreplay/scripts/schema

    # Include the installed version as a boundary even if it has no migration directory.
    migration_versions=()
    while IFS= read -r ver; do
        migration_versions+=("$ver")
    done < <(
        {
            echo "$PREVIOUS_APP_VERSION"
            for dir in db/init_dbs/"$db"/[0-9]*/; do
                [[ -d "$dir" ]] && basename "$dir"
            done
        } | sort -Vu | awk -v prev="$PREVIOUS_APP_VERSION" '$0 == prev { found=1; next } found'
    )
    echo "Migration version: ${migration_versions[*]}"
    # Can't pass the space seperated array to ansible for migration. So joining them with ,
    joined_migration_versions=$(
        IFS=,
        echo "${migration_versions[*]}"
    )

    cd -

    case "$1" in
    postgresql)
        /bin/bash postgresql.sh migrate $joined_migration_versions
        ;;
    minio)
        /bin/bash minio.sh migrate $joined_migration_versions
        ;;
    clickhouse)
        /bin/bash clickhouse.sh migrate $joined_migration_versions
        ;;
    kafka)
        /bin/bash kafka.sh migrate $joined_migration_versions
        ;;
    *)
        echo "Unknown operation for db migration; exiting."
        exit 1
        ;;
    esac
}

function init() {
    case $1 in
    postgresql)
        /bin/bash postgresql.sh init
        ;;
    minio)
        /bin/bash minio.sh migrate $migration_versions
        ;;
    clickhouse)
        /bin/bash clickhouse.sh init
        ;;
    kafka)
        /bin/bash kafka.sh init
        ;;
    *)
        echo "Unknown operation for db init; exiting."
        exit 1
        ;;

    esac
}

# dbops.sh true(upgrade) clickhouse
case "$is_migrate" in
"false")
    init $2
    ;;
"true")
    migration $2
    ;;
*)
    echo "Unknown operation for db migration; exiting."
    exit 1
    ;;
esac
