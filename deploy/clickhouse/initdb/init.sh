#!/bin/bash
# Applies schema.sql. Runs on first start (empty volume) and is safe to re-run:
#   docker compose -f deploy/docker-compose.yml exec clickhouse /docker-entrypoint-initdb.d/init.sh
# (`pnpm db:migrate` runs exactly that). See docs/implementation/storage.md, "Schema application".
set -euo pipefail
ch() { clickhouse client --user "${CLICKHOUSE_USER:-default}" --password "${CLICKHOUSE_PASSWORD:-}" "$@"; }

# Volumes from before workspaces and projects can't be brought up to date in place (pre-release):
# they need the one-off reset in deploy/clickhouse/reset.sql (`pnpm db:reset`), which drops all data.
if [ "$(ch -q "EXISTS TABLE ivy.otel_traces")" = 1 ] &&
  [ "$(ch -q "SELECT count() FROM system.columns WHERE database = 'ivy' AND table = 'otel_traces' AND name = 'ProjectId'")" = 0 ]; then
  echo "error: this ClickHouse volume predates workspaces and projects. Run the pre-release reset once:" >&2
  echo "  pnpm db:reset   (drops the ivy and ivy_control databases; see deploy/README.md)" >&2
  exit 1
fi

# When conf.d/system-logs.xml changes a system log table's definition, ClickHouse renames the old table to
# <name>_<n> on the next flush and creates a new one. The old copies have no TTL, so drop them.
ch -q "SYSTEM FLUSH LOGS"
for t in $(ch -q "SELECT name FROM system.tables WHERE database = 'system' AND match(name, '_log_[0-9]+$')"); do
  ch -q "DROP TABLE system.\`$t\` SYNC"
  echo "dropped superseded system.$t"
done

sed "s/{{RETENTION_DAYS}}/${IVY_RETENTION_DAYS:-30}/g" /ivy/schema.sql | ch --multiquery
echo "ivy schema applied (retention ${IVY_RETENTION_DAYS:-30} days)"

# Optional cold tier (cold-storage/storage.xml, installed when IVY_COLD_STORAGE_URL is set): spans move to
# object storage after IVY_COLD_STORAGE_AFTER_DAYS and are still deleted after the retention. The TTL is only
# rewritten when it differs, since changing it re-evaluates every part.
if [ "$(ch -q "SELECT count() FROM system.storage_policies WHERE policy_name = 'ivy_tiered'")" != 0 ]; then
  ch -q "ALTER TABLE ivy.otel_traces MODIFY SETTING storage_policy = 'ivy_tiered'"
  ttl="toDateTime(Timestamp) + toIntervalDay(${IVY_COLD_STORAGE_AFTER_DAYS:-3}) TO VOLUME 'cold', toDateTime(Timestamp) + toIntervalDay(${IVY_RETENTION_DAYS:-30})"
  if [ "$(ch --param_ttl="TTL $ttl SETTINGS" -q "SELECT position(create_table_query, {ttl:String}) > 0 FROM system.tables WHERE database = 'ivy' AND name = 'otel_traces'")" != 1 ]; then
    ch -q "ALTER TABLE ivy.otel_traces MODIFY TTL $ttl SETTINGS materialize_ttl_after_modify = 0"
    ch -q "ALTER TABLE ivy.otel_traces MATERIALIZE TTL SETTINGS mutations_sync = 0"
    echo "otel_traces: cold storage after ${IVY_COLD_STORAGE_AFTER_DAYS:-3} days"
  fi
fi
