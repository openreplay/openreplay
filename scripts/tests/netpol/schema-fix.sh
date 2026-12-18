#!/bin/bash
# Test-box workaround, not a product fix.
# The EE schema on main has no projects_ingest_keys (PG) and no otel DB (CH).
# Only the OSS schema has them (F24, F25). Apply the OSS DDL so otlp works.
HERE=$(cd "$(dirname "$0")" && pwd)
set -euo pipefail
K=$(kubectl -n db get secret postgresql -o jsonpath="{.data}" | jq -r 'keys[0]')
P=$(kubectl -n db get secret postgresql -o jsonpath="{.data.$K}" | base64 -d)
kubectl -n db exec -i postgresql-0 -- env PGPASSWORD="$P" psql -U postgres -d postgres -q \
  -c "select 1 from public.projects_ingest_keys limit 0" >/dev/null 2>&1 ||
  kubectl -n db exec -i postgresql-0 -- env PGPASSWORD="$P" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q < "$HERE/ingest_keys.sql"
kubectl -n db exec -i databases-clickhouse-0 -c clickhouse -- sh -c \
  'clickhouse-client -u "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD" --multiquery' < "$HERE/otel.sql"
kubectl -n db exec databases-clickhouse-0 -c clickhouse -- sh -c \
  'clickhouse-client -u "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD" -q "show tables from otel"' | xargs echo "otel tables:"
echo SCHEMA_FIX_DONE
