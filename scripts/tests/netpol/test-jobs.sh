#!/bin/bash
# Jobs in ns db work with the policies on (startup gap, F47 and F48).
#  J1: helm upgrade databases with an old password runs the password hook,
#      and the hook passes. The old password is the current one, so the
#      hook changes nothing.
#  J2: a job from the clickhouse-backup cron makes a backup.
# Needs: the databases release with networkPolicy.enabled=true, OR_SRC.
set -u
CHART=${OR_SRC:-$HOME/or-np2}/scripts/helmcharts/databases
bad=0

kubectl -n db get netpol databases-postgresql >/dev/null || { echo "policies are off"; exit 1; }
PW=$(helm -n db get values databases -o json | jq -r '.postgresql.postgresqlPassword')
if helm -n db upgrade databases "$CHART" --reuse-values --timeout 5m \
  --set postgresql.oldPostgresqlPassword="$PW" >/dev/null; then
  echo "J1 PASS password hook passed"
else
  echo "J1 FAIL password hook failed:"
  kubectl -n db logs job/update-db-passwords --all-containers --tail=4 2>&1 | sed 's/^/   /'
  bad=1
fi
# Remove the old password again, so that later upgrades do not run the hook.
helm -n db upgrade databases "$CHART" --reuse-values --timeout 5m \
  --set postgresql.oldPostgresqlPassword= >/dev/null || echo "WARN: reset of oldPostgresqlPassword failed"

kubectl -n db delete job np-backup-test --ignore-not-found --wait >/dev/null
kubectl -n db create job np-backup-test --from=cronjob/clickhouse-backup >/dev/null
kubectl -n db wait job/np-backup-test --for=jsonpath='{.status.conditions[0].status}'=True --timeout=180s >/dev/null
NAME=$(kubectl -n db logs job/np-backup-test -c clickhouse-backup 2>/dev/null | grep -o 'openreplay_clickhouse_backup[0-9T-]*' | head -1)
CH=$(kubectl -n db get pod -l app.kubernetes.io/name=clickhouse -o name | head -1)
if [ -n "$NAME" ] && kubectl -n db exec "$CH" -c clickhouse-backup -- clickhouse-backup list local 2>/dev/null | grep -q "$NAME"; then
  echo "J2 PASS backup $NAME exists"
else
  echo "J2 FAIL no backup ${NAME:-?} (job: $(kubectl -n db get job np-backup-test -o jsonpath='{.status.succeeded}/{.status.failed}'))"
  bad=1
fi

[ $bad = 0 ] && echo "TEST PASS" || { echo "TEST FAIL"; exit 1; }
