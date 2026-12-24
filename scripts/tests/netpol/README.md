# NetworkPolicy e2e test (EE, k3s)

This test proves that `networkPolicy.enabled=true` breaks no OpenReplay EE
feature. It runs real user flows through the public domain and records each
packet that a policy drops. OSS has only the static check
`scripts/helmcharts/test_network_policy.sh`.

```
 reinstall.sh true ──▶ np-run.sh ──▶ e2e.sh (E1..E12) ──▶ PASS / FAIL / SKIP
                          │              └─ probe.sh (E12: allowed and denied flows)
                          └─ NFLOG pcap ──▶ nflog-prefix.py ──▶ np-classify.py
```

## Run

On a single-node k3s test box. The test wipes k3s and all data.

```
export DOMAIN=<openreplay domain> OR_SRC=<repo checkout> NP_WORK=/tmp/np
bash build-all.sh          # only when the chart tags are not published
bash reinstall.sh true     # true = policies on, false = baseline
bash np-run.sh $NP_WORK/run/on1
bash test-jobs.sh          # policies on: password hook and backup cron
```

A fresh install runs the hooks before the policies exist. `test-jobs.sh`
tests the Jobs that start when the policies are already in place.

`e2e.sh` downloads Chromium for the browser checks. On a new host, install its
system libraries one time: `sudo npx playwright install-deps chromium`.

`reinstall.sh` reads the EE license from `~/ee.yaml`. Runs, caches and the
image tar go to `$NP_WORK`. The test does not write into this folder.

Run `false` first. A check that fails with the policies off is a fault in
the test, not in the policies.

## Read the drop record

`np-classify.py` sorts each NFLOG packet:

| Group | Meaning |
|---|---|
| probe | a deny that probe.sh expects |
| metadata | a call to 169.254.169.254, blocked as intended |
| startup | a new pod in its first 10 s, see below |
| unknown | a real drop with no known cause: find the cause |
| policy-miss | a log line only, no drop |

**policy-miss:** kube-router logs `DROP by policy <name>` when one policy
does not allow a packet, even if a different policy on the same pod allows
it. Only a packet without this prefix is a real drop. Text `tcpdump` does not
show the prefix, so the test saves a pcap.

**startup:** kube-router adds the IP of a new pod to its allow lists about
1 s after the container starts. A new pod can restart 1 or 2 times. This is
expected.

## Self tests

```
bash test-layout.sh && bash test-classify.sh && bash test-prefix.sh && bash test-build.sh && bash test-reinstall.sh \
  && bash test-probe.sh && bash test-np-run.sh
```

## Test-box workarounds

- `schema-fix.sh`, `otel.sql`, `ingest_keys.sql`: the EE schema has no otel
  tables and no ingest keys table. This is not a product fix.
- `imds-setup.sh`: a fake metadata endpoint, because the box is not on a
  cloud with 169.254.169.254.
