import type { ClickHouseClient } from '@clickhouse/client';

/** The fullest disk's used share (0–1) on this server, or undefined when ClickHouse doesn't answer. */
export async function diskUsed(client: ClickHouseClient): Promise<number | undefined> {
  try {
    const result = await client.query({ query: 'SELECT free_space, total_space FROM system.disks WHERE total_space > 0', format: 'JSONEachRow' });
    const disks = await result.json<{ free_space: number; total_space: number }>();
    return Math.max(0, ...disks.map((d) => 1 - d.free_space / d.total_space));
  } catch {
    return undefined;
  }
}
