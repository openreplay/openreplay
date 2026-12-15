#!/bin/bash

set -e

# Default to 4 days.
RETENTION_TIME=${RETENTION_TIME:-345600000}
REPLICATION_FACTOR=${REPLICATION_FACTOR:-2}
# Optional: roll segments every SEGMENT_TIME ms. Redpanda scans the whole
# active segment for timestamp lookups, so low-traffic topics that never roll
# make consumer offset commits time out (OR-4048).
TOPIC_CONFIG="retention.ms=${RETENTION_TIME}${SEGMENT_TIME:+,segment.ms=${SEGMENT_TIME}}"

topics=(
    "raw"
    "raw-ios"
    "raw-images"
    "canvas-images"
    "trigger"
    "canvas-trigger"
    "mobile-trigger"
    "cache"
    "raw-assets"
    "analytics"
    "raw-analytics"
    "quickwit"
    "video-replays"
    "otel-logs"
    "otel-traces"
)

touch /tmp/config.txt

if [[ $KAFKA_SSL == "true" ]]; then
    echo 'security.protocol=SSL' >/tmp/config.txt
fi

# Each kafka CLI call boots a JVM, so list once and skip creating topics that
# exist. Retry the list once; if it still fails, create everything as before.
function list_topics() {
    kafka-topics.sh --list --bootstrap-server ${KAFKA_HOST}:${KAFKA_PORT} --command-config /tmp/config.txt && return
    echo "Listing topics failed; retrying once" >&2
    sleep 5
    kafka-topics.sh --list --bootstrap-server ${KAFKA_HOST}:${KAFKA_PORT} --command-config /tmp/config.txt && return
    echo "Listing topics failed; creating all topics" >&2
}

function init() {
    echo "Initializing kafka"
    existing=$(list_topics)
    for topic in "${topics[@]}"; do
        if grep -qxF -- "$topic" <<<"$existing"; then
            echo "Topic exists, updating config: $topic"
        else
            echo "Creating topic: $topic"
            kafka-topics.sh --create --bootstrap-server ${KAFKA_HOST}:${KAFKA_PORT} --replication-factor ${REPLICATION_FACTOR} --partitions 16 --topic ${topic} --command-config /tmp/config.txt || true
        fi
        kafka-configs.sh --bootstrap-server ${KAFKA_HOST}:${KAFKA_PORT} --entity-type topics --alter --add-config ${TOPIC_CONFIG} --entity-name=${topic} --command-config /tmp/config.txt || true
    done
}

# /bin/bash kafka.sh migrate $migration_versions
case "$1" in
migrate)
    init
    ;;
init)
    init
    ;;
*)
    echo "Unknown operation for kafka migration; exiting."
    exit 1
    ;;
esac
