#!/bin/bash
# Rolling upgrade of the 2-node chart default (replicaCount: 2) from the
# old image to the new image, like a StatefulSet roll (kafka-1 first).
#   c1 old 2-node cluster forms, topic with replication factor 2
#   c2 mixed cluster (kafka-1 new, kafka-0 old) accepts writes
#   c3 all nodes new: messages from before and during the roll are read
#   c4 kafka-features.sh finalizes metadata.version to 4.2
#   c5 after a restart of both nodes, the cluster reads and writes
#
# Usage: test_kafka_cluster.sh [new_image] [old_image]
# Needs docker.
set -u
NEW=${1:-local/kafka:4}
OLD=${2:-ghcr.io/openreplay/kafka:3}
NET=or-kafka-cluster-$$
fails=0
ok() { echo "PASS $1"; }
ko() { echo "FAIL $1"; fails=$((fails + 1)); }

cleanup() {
    docker rm -f kafka-0 kafka-1 >/dev/null 2>&1
    docker volume rm $NET-0 $NET-1 >/dev/null 2>&1
    docker network rm $NET >/dev/null 2>&1
}
trap cleanup EXIT
cleanup

# Same env as scripts/helmcharts/databases/charts/kafka, replicaCount: 2
env=(
    -e KAFKA_CLUSTER_ID=Sjg_Rr1iQbO9xpahgDbYpQ
    -e KAFKA_PROCESS_ROLES=broker,controller
    -e KAFKA_CONTROLLER_QUORUM_VOTERS=1@kafka-0:9093,2@kafka-1:9093
    -e KAFKA_CONTROLLER_LISTENER_NAMES=INTERNAL
    -e KAFKA_LISTENERS=CLIENT://:9092,INTERNAL://:9093
    -e 'KAFKA_ADVERTISED_LISTENERS=CLIENT://${MY_POD_NAME}:9092'
    -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=CLIENT:PLAINTEXT,INTERNAL:PLAINTEXT
    -e KAFKA_INTER_BROKER_LISTENER_NAME=CLIENT
    -e KAFKA_LOG_DIRS=/bitnami/kafka/data -e LOG_DIR=/bitnami/kafka/logs
    -e KAFKA_MESSAGE_MAX_BYTES=3145728 -e KAFKA_REPLICA_FETCH_MAX_BYTES=3145728
    -e KAFKA_CFG_DEFAULT_REPLICATION_FACTOR=1
    -e KAFKA_CFG_OFFSETS_TOPIC_REPLICATION_FACTOR=1
    -e KAFKA_CFG_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1
    -e KAFKA_CFG_TRANSACTION_STATE_LOG_MIN_ISR=1
    -e KAFKA_CFG_AUTO_CREATE_TOPICS_ENABLE=true
    -e KAFKA_CFG_DELETE_TOPIC_ENABLE=false
)
node() { # <ordinal> <image>
    docker rm -f kafka-$1 >/dev/null 2>&1
    docker run -d --name kafka-$1 --hostname kafka-$1 --network $NET --user 1001 \
        -e MY_POD_NAME=kafka-$1 -e KAFKA_NODE_ID=kafka-$1 "${env[@]}" \
        -v $NET-$1:/bitnami/kafka "$2" >/dev/null
}
kcli() { # <cmd...>, always with the new image tools
    docker run --rm -i --network $NET --entrypoint "" "$NEW" "$@"
}
bs=kafka-0:9092,kafka-1:9092
ready() { # wait until both brokers are in the ISR of topic raw
    for _ in $(seq 90); do
        kcli kafka-topics.sh --bootstrap-server $bs --describe --topic raw 2>/dev/null |
            grep -qE 'Isr: (1,2|2,1)' && return 0
        sleep 2
    done
    docker logs --tail 20 kafka-0; docker logs --tail 20 kafka-1
    return 1
}
produce() { echo "$1" | kcli kafka-console-producer.sh --bootstrap-server $bs \
    --topic raw --producer-property acks=all >/dev/null 2>&1; }
consume() { kcli kafka-console-consumer.sh --bootstrap-server $bs --topic raw \
    --from-beginning --max-messages "$1" --timeout-ms 30000 2>/dev/null | sort | tr '\n' ' '; }
roll() { # <ordinal> <image>
    docker stop -t 60 kafka-$1 >/dev/null
    node "$1" "$2"
}
running() { docker inspect -f '{{.Config.Image}}' kafka-0 kafka-1 | sort -u | tr '\n' ' '; }

docker network create $NET >/dev/null
node 0 "$OLD"; node 1 "$OLD"
for _ in $(seq 90); do
    kcli kafka-topics.sh --bootstrap-server $bs --create --topic raw \
        --partitions 2 --replication-factor 2 >/dev/null 2>&1 && break
    sleep 2
done
if ready && produce m1; then ok "c1 old cluster with rf=2"; else ko "c1 old cluster"; fi

roll 1 "$NEW"
if ready && produce m2; then ok "c2 mixed cluster accepts writes"; else ko "c2 mixed cluster"; fi

roll 0 "$NEW"
got=$(ready && consume 2)
[[ $(running) == "$NEW " && $got == "m1 m2 " ]] && ok "c3 all new, read: $got" ||
    ko "c3 images: $(running) read: '$got'"

kcli kafka-features.sh --bootstrap-server $bs upgrade --release-version 4.2 >/dev/null 2>&1
mv=$(kcli kafka-features.sh --bootstrap-server $bs describe 2>/dev/null |
    grep -oP 'Feature: metadata.version\s+SupportedMinVersion: \S+\s+SupportedMaxVersion: \S+\s+FinalizedVersionLevel: \K\S+')
[[ $mv == 4.2* ]] && ok "c4 metadata.version $mv" || ko "c4 metadata.version '$mv'"

docker stop -t 60 kafka-0 kafka-1 >/dev/null
node 0 "$NEW"; node 1 "$NEW"
got=$(ready && produce m3 && consume 3)
[[ $got == "m1 m2 m3 " ]] && ok "c5 restart, read: $got" || ko "c5 read: '$got'"

echo "failures: $fails"
exit $((fails > 0))
