#!/usr/bin/env python3
"""Classify kube-router NFLOG drops of one run.

Usage: np-classify.py <run-dir>
Reads  nflog.txt    nflog-prefix.py output: "<time> <src:port> <dst:port> [flags] |prefix|"
       podmap.txt   "<snapshotISO> <ns/name> <ip> <startISO>" lines, taken during the run
       run-date.txt YYYY-MM-DD of the run (nflog has only the time)
kube-router logs twice. Each policy chain logs "DROP by policy <ns/name>" when
that one policy does not allow the packet, even if a later policy allows it (F34).
Only the pod chain rule, which has no prefix, comes before the real REJECT.
  policy-miss  prefix "DROP by policy ...": one policy did not match, no drop
Real drops (no prefix), first match wins:
  probe     source or destination is a probe.sh pod (np-*)
  metadata  destination is 169.254.169.254 (expected deny)
  startup   source or destination pod started < STARTUP_S before the packet (F32)
  unknown   anything else
"""
import re
import sys
from collections import Counter
from datetime import datetime, timezone

STARTUP_S = 10
PKT = re.compile(r"^(\d\d:\d\d:\d\d\.\d+) (\d+\.\d+\.\d+\.\d+):\d+ (\d+\.\d+\.\d+\.\d+):(\d+) \[\w*\] \|(.*)\|$")


def ts(iso):
    return datetime.strptime(iso, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp()


def main(run):
    day = open(f"{run}/run-date.txt").read().strip()
    pods = {}  # ip -> [(snapshot_ts, name, start_ts)]
    for line in open(f"{run}/podmap.txt"):
        f = line.split()
        if len(f) == 4 and f[2] != "<none>":
            pods.setdefault(f[2], []).append((ts(f[0]), f[1], ts(f[3])))

    def who(ip, t):
        c = pods.get(ip)
        if not c:
            return ip, None
        _, name, start = min(c, key=lambda e: abs(e[0] - t))
        return name, start

    groups, unknown, miss = Counter(), Counter(), Counter()
    for line in open(f"{run}/nflog.txt"):
        m = PKT.match(line)
        if not m:
            continue
        if m.group(5).startswith("DROP by policy "):
            groups["policy-miss"] += 1
            miss[m.group(5)[len("DROP by policy "):]] += 1
            continue
        t = ts(f"{day}T{m.group(1).split('.')[0]}Z") + float("0." + m.group(1).split(".")[1])
        src, sstart = who(m.group(2), t)
        dst, dstart = who(m.group(3), t)
        port = m.group(4)
        base = lambda n: n.split("/")[-1]
        if base(src).startswith("np-") or base(dst).startswith("np-"):
            g = "probe"
        elif m.group(3) == "169.254.169.254":
            g = "metadata"
        elif any(s is not None and 0 <= t - s < STARTUP_S for s in (sstart, dstart)):
            g = "startup"
        else:
            g = "unknown"
            unknown[f"{src} -> {dst}:{port}"] += 1
        groups[g] += 1

    for g in ("probe", "metadata", "startup", "unknown", "policy-miss"):
        print(f"{g} {groups[g]}")
    for k, n in unknown.most_common():
        print(f"UNKNOWN {n} {k}")
    for k, n in miss.most_common():
        print(f"MISS {n} {k}")


if __name__ == "__main__":
    main(sys.argv[1])
