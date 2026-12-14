#!/bin/sh
# Installs the optional cold tier's storage config when IVY_COLD_STORAGE_URL is set, then starts the image's
# own entrypoint. See docs/implementation/storage.md, "Cold storage".
set -e
target=/etc/clickhouse-server/config.d/ivy-cold-storage.xml
if [ -n "$IVY_COLD_STORAGE_URL" ]; then
  export IVY_COLD_STORAGE_CACHE_SIZE="${IVY_COLD_STORAGE_CACHE_SIZE:-10Gi}"
  # Without keys, ClickHouse falls back to the instance role (the same credentials backups use).
  if [ -n "$IVY_COLD_STORAGE_ACCESS_KEY_ID" ]; then
    export AWS_ACCESS_KEY_ID="$IVY_COLD_STORAGE_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$IVY_COLD_STORAGE_SECRET_ACCESS_KEY"
  fi
  cp /ivy/cold-storage/storage.xml "$target"
else
  rm -f "$target"
fi
exec /entrypoint.sh "$@"
