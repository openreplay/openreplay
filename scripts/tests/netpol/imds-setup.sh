#!/bin/bash
# Fake metadata endpoint 169.254.169.254:80 behind a veth, so pod traffic
# goes through the node FORWARD path like real cloud metadata. Idempotent.
set -e
if ! ip netns list | grep -q '^imds'; then
  sudo ip netns add imds
  sudo ip link add imds-h type veth peer name imds-n
  sudo ip link set imds-n netns imds
  sudo ip addr add 169.254.100.1/30 dev imds-h
  sudo ip link set imds-h up
  sudo ip -n imds addr add 169.254.169.254/32 dev imds-n
  sudo ip -n imds addr add 169.254.100.2/30 dev imds-n
  sudo ip -n imds link set imds-n up
  sudo ip -n imds link set lo up
  sudo ip -n imds route add default via 169.254.100.1
fi
ip route show 169.254.169.254 | grep -q imds-h || sudo ip route add 169.254.169.254/32 via 169.254.100.2 dev imds-h
pgrep -f 'http.server 80 --bind 169.254.169.254' >/dev/null || \
  sudo sh -c 'nohup ip netns exec imds python3 -m http.server 80 --bind 169.254.169.254 >/var/log/np-imds.log 2>&1 &'
sleep 1
curl -s -o /dev/null -w "node->imds %{http_code}\n" -m3 http://169.254.169.254/
