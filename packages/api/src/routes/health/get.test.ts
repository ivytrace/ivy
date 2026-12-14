import type { ClickHouseClient } from '@clickhouse/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { setClientsForTests } from '../../lib/clickhouse/client.js';

const app = createApp({ uiDir: '/nonexistent' });
let disks: { free_space: number; total_space: number }[] | Error;

const fake = {
  query: async () => {
    if (disks instanceof Error) throw disks;
    const rows = disks;
    return { json: async () => rows };
  },
} as unknown as ClickHouseClient;

beforeEach(() => setClientsForTests({ control: fake, shard: fake }));
afterAll(() => setClientsForTests(undefined));

async function health() {
  const res = await app.request('/api/health');
  return { status: res.status, body: await res.json() };
}

describe('GET /api/health', () => {
  it('is healthy while every ClickHouse disk has room', async () => {
    disks = [{ free_space: 60, total_space: 100 }];
    expect(await health()).toEqual({ status: 200, body: { ok: true, clickhouse: true, disk: true, diskUsed: 0.4 } });
  });

  it('fails when a disk is almost full, but still reports ClickHouse as up', async () => {
    disks = [
      { free_space: 60, total_space: 100 },
      { free_space: 5, total_space: 100 },
    ];
    expect(await health()).toEqual({ status: 503, body: { ok: false, clickhouse: true, disk: false, diskUsed: 0.95 } });
  });

  it('fails when ClickHouse does not answer', async () => {
    disks = new Error('connect ECONNREFUSED');
    expect(await health()).toEqual({ status: 503, body: { ok: false, clickhouse: false, disk: false, diskUsed: null } });
  });
});
