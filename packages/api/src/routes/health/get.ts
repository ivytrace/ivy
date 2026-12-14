import type { Context } from 'hono';
import { controlClient, shardClient } from '../../lib/clickhouse/client.js';
import { diskUsed } from '../../lib/clickhouse/disks.js';
import { shardConfigs } from '../../lib/tenancy/shards.js';

/** Above this share of a ClickHouse disk in use, the health check fails. */
export const MAX_DISK_USED = 0.9;

export async function getHealth(c: Context) {
  const used = await Promise.all([controlClient(), ...[...shardConfigs().keys()].map(shardClient)].map(diskUsed));
  const clickhouse = used.every((u) => u !== undefined);
  const highest = clickhouse ? Math.max(...(used as number[])) : null;
  const disk = highest !== null && highest < MAX_DISK_USED;
  const ok = clickhouse && disk;
  return c.json({ ok, clickhouse, disk, diskUsed: highest === null ? null : Math.round(highest * 1000) / 1000 }, ok ? 200 : 503);
}
