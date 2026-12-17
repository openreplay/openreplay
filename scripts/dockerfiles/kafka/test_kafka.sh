#!/bin/bash
# Checks the kafka image with the env of the databases chart.
#   k1 the new image is Kafka 4
#   k2 old image formats the data, new image starts on the same volume
#   k3 a message written by the old image is read by the new image
#   k4 the migration script (kafka.sh init) creates the topics
#   k5 the new image starts on an empty volume
#
# Usage: test_kafka.sh [new_image] [old_image]
# Needs docker.
set -u
DIR=$(cd "$(dirname "$0")" && pwd)
NEW=${1:-local/kafka:4}
OLD=${2:-ghcr.io/openreplay/kafka:3}
MIG=$(realpath "$DIR/../../helmcharts/openreplay/files/kafka.sh")
NET=or-kafka-test-$$
VOL=or-kafka-test-$$
fails=0
ok() { echo "PASS $1"; }
ko() { echo "FAIL $1"; fails=$((fails + 1)); }

cleanup() {
    docker rm -f kafka-0 >/dev/null 2>&1
    docker volume rm $VOL ${VOL}-empty >/dev/null 2>&1
    docker network rm $NET >/dev/null 2>&1
}
trap cleanup EXIT
cleanup

# Same env as scripts/helmcharts/databases/charts/kafka (single node)
env=(
    -e MY_POD_NAME=kafka-0 -e KAFKA_NODE_ID=kafka-0
    -e KAFKA_CLUSTER_ID=Sjg_Rr1iQbO9xpahgDbYpQ
    -e KAFKA_PROCESS_ROLES=broker,controller
    -e KAFKA_CONTROLLER_QUORUM_VOTERS=1@kafka-0:9093
    -e KAFKA_CONTROLLER_LISTENER_NAMES=INTERNAL
    -e KAFKA_LISTENERS=CLIENT://:9092,INTERNAL://:9093
    -e 'KAFKA_ADVERTISED_LISTENERS=CLIENT://${MY_POD_NAME}:9092'
    -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=CLIENT:PLAINTEXT,INTERNAL:PLAINTEXT
    -e KAFKA_INTER_BROKER_LISTENER_NAME=CLIENT
    -e KAFKA_LOG_DIRS=/bitnami/kafka/data -e LOG_DIR=/bitnami/kafka/logs
    -e KAFKA_MESSAGE_MAX_BYTES=3145728 -e KAFKA_REPLICA_FETCH_MAX_BYTES=3145728
    -e KAFKA_LOG_RETENTION_HOURS=168 -e KAFKA_LOG_RETENTION_BYTES=1073741824
    -e KAFKA_LOG_SEGMENT_BYTES=1073741824
    -e KAFKA_CFG_DEFAULT_REPLICATION_FACTOR=1
    -e KAFKA_CFG_OFFSETS_TOPIC_REPLICATION_FACTOR=1
    -e KAFKA_CFG_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1
    -e KAFKA_CFG_TRANSACTION_STATE_LOG_MIN_ISR=1
    -e KAFKA_CFG_AUTO_CREATE_TOPICS_ENABLE=true
    -e KAFKA_CFG_DELETE_TOPIC_ENABLE=false
    -e KAFKA_CFG_ALLOW_EVERYONE_IF_NO_ACL_FOUND=true
    -e KAFKA_CFG_SUPER_USERS=User:admin
)
start() { # <image> <volume>
    docker rm -f kafka-0 >/dev/null 2>&1
    docker run -d --name kafka-0 --hostname kafka-0 --network $NET --user 1001 \
        "${env[@]}" -v "$2":/bitnami/kafka "$1" >/dev/null
    for _ in $(seq 60); do
        kcli "$1" kafka-topics.sh --bootstrap-server kafka-0:9092 --list \
            >/dev/null 2>&1 && return 0
        sleep 2
    done
    docker logs --tail 30 kafka-0
    return 1
}
kcli() { # <image> <cmd...>
    local img=$1; shift
    docker run --rm -i --network $NET --entrypoint "" "$img" "$@"
}

docker network create $NET >/dev/null

v=$(kcli "$NEW" kafka-topics.sh --version 2>/dev/null | grep -oE '^[0-9]+' | head -1)
[[ $v == 4 ]] && ok "k1 new image is kafka 4" || ko "k1 kafka version '$v', want 4"

if start "$OLD" $VOL; then
    kcli "$OLD" kafka-topics.sh --bootstrap-server kafka-0:9092 --create \
        --topic raw --partitions 1 --replication-factor 1 >/dev/null
    echo hello-from-3 | kcli "$OLD" kafka-console-producer.sh \
        --bootstrap-server kafka-0:9092 --topic raw >/dev/null
else
    ko "k2 old image did not start"
fi
docker stop -t 30 kafka-0 >/dev/null

if start "$NEW" $VOL; then
    ok "k2 new image starts on old data"
    got=$(kcli "$NEW" kafka-console-consumer.sh --bootstrap-server kafka-0:9092 \
        --topic raw --from-beginning --max-messages 1 --timeout-ms 20000 2>/dev/null)
    [[ $got == hello-from-3 ]] && ok "k3 old message read" || ko "k3 got '$got'"
    out=$(docker run --rm --network $NET --entrypoint bash \
        -e KAFKA_HOST=kafka-0 -e KAFKA_PORT=9092 -e REPLICATION_FACTOR=1 \
        -v "$MIG":/tmp/kafka.sh:ro "$NEW" /tmp/kafka.sh init 2>&1)
    topics=$(kcli "$NEW" kafka-topics.sh --bootstrap-server kafka-0:9092 --list)
    grep -qx otel-logs <<<"$topics" && grep -qx video-replays <<<"$topics" &&
        ok "k4 kafka.sh init created topics" || ko "k4 topics: $(echo $topics) ${out: -300}"
else
    ko "k2 new image did not start on old data"
fi

docker volume create ${VOL}-empty >/dev/null
start "$NEW" ${VOL}-empty && ok "k5 new image starts on empty volume" ||
    ko "k5 new image did not start on empty volume"

echo "failures: $fails"
exit $((fails > 0))
