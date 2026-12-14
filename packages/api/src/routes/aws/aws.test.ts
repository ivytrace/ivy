import {
  GetFunctionConfigurationCommand,
  LambdaClient,
  ListFunctionsCommand,
  ListLayerVersionsCommand,
  UpdateFunctionConfigurationCommand,
} from '@aws-sdk/client-lambda';
import { GetResourcesCommand, ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { mockClient } from 'aws-sdk-client-mock';
import { CloudWatchClient, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import type { createApp } from '../../app.js';
import { resetAwsClientsForTests } from '../../lib/aws/clients.js';
import { resetEventLimitForTests } from '../../lib/aws/event-limit.js';
import { resetLayerCacheForTests, setLayerZipForTests } from '../../lib/aws/lambda.js';
import { memoryStore } from '../../lib/aws/memory-store.js';
import { clearQuickCreateCacheForTests } from '../../lib/aws/publish.js';
import { syncInProgress } from '../../lib/aws/scheduler.js';
import { setAwsStore } from '../../lib/aws/store.js';
import { ensureDefaultTenant } from '../../lib/tenancy/tenants.js';
import { appFor, DEFAULT_PROJECT, resetTenancyForTests, testWorkspace } from '../../lib/tenancy/testing.js';

let app: ReturnType<typeof createApp>;
const lambda = mockClient(LambdaClient);
const tagging = mockClient(ResourceGroupsTaggingAPIClient);
const sts = mockClient(STSClient);
const cloudwatch = mockClient(CloudWatchClient);

const ACCOUNT_ID = '123456789012';
const LAYER = `arn:aws:lambda:eu-west-1:${ACCOUNT_ID}:layer:ivy-trace-nodejs:1`;
const IVY_ENV = { AWS_LAMBDA_EXEC_WRAPPER: '/opt/ivy-wrapper', IVY_ENDPOINT: 'https://ingest.example.com', IVY_API_KEY: 'ingest-key' };
const fnArn = (name: string) => `arn:aws:lambda:eu-west-1:${ACCOUNT_ID}:function:${name}`;
const W = '/api/w/default/aws';

const CREDS = {
  Credentials: { AccessKeyId: 'AKIA', SecretAccessKey: 's', SessionToken: 't', Expiration: new Date(Date.now() + 3600_000) },
};

let mem: ReturnType<typeof memoryStore>;
let hooks = '';

/** A publish-cfn-template hook in a fresh hooks directory. */
function publishHook(body: string) {
  hooks = mkdtempSync(path.join(tmpdir(), 'ivy-hooks-'));
  const file = path.join(hooks, 'publish-cfn-template');
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  vi.stubEnv('IVY_HOOKS_DIR', hooks);
}

const json = (body: unknown, method = 'POST') => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const req = async (path: string, init?: RequestInit) => (await app.request(path, init)).json() as Promise<Record<string, any>>;

async function connect() {
  const res = await app.request(`${W}/accounts`, json({ account_id: ACCOUNT_ID, regions: ['eu-west-1'], name: 'Prod' }));
  return (await res.json()) as Record<string, any>;
}

/** Waits for the background sync started by a route. */
async function settle(id: string) {
  const account = await mem.store.getAccount('default', id);
  if (account) await syncInProgress(account);
}

async function connected() {
  const a = await connect();
  await app.request(`${W}/accounts/${a.id}/verify`, { method: 'POST' });
  await settle(a.id);
  return a;
}

const stackTag = (name: string, stack: string) => ({ ResourceARN: fnArn(name), Tags: [{ Key: 'aws:cloudformation:stack-name', Value: stack }] });

beforeEach(async () => {
  await resetTenancyForTests();
  await ensureDefaultTenant('ingest-key');
  app = await appFor();
  hooks = path.join(tmpdir(), 'ivy-no-hooks');
  lambda.reset();
  tagging.reset();
  sts.reset();
  cloudwatch.reset();
  cloudwatch.on(GetMetricDataCommand).resolves({ MetricDataResults: [] });
  resetAwsClientsForTests();
  resetLayerCacheForTests();
  resetEventLimitForTests();
  setLayerZipForTests({ bytes: new Uint8Array([1]), sha256: 'hash' });
  mem = memoryStore();
  setAwsStore(mem.store);
  vi.stubEnv('IVY_AWS_PRINCIPAL_ARN', 'arn:aws:iam::999999999999:role/ivy');
  vi.stubEnv('IVY_HOOKS_DIR', hooks);
  clearQuickCreateCacheForTests();
  vi.stubEnv('IVY_INGEST_PUBLIC_URL', 'https://ingest.example.com');
  vi.stubEnv('IVY_INGEST_API_KEY', 'ingest-key');
  vi.stubEnv('IVY_PUBLIC_URL', 'https://ivy.example.com');
  sts.on(AssumeRoleCommand).resolves(CREDS);
  tagging.on(GetResourcesCommand).resolves({ ResourceTagMappingList: [stackTag('orders', 'shop-prod'), stackTag('payments', 'shop-prod'), stackTag('stage-orders', 'shop-staging')] });
  lambda.on(ListLayerVersionsCommand).resolves({ LayerVersions: [{ LayerVersionArn: LAYER, Description: 'sha256:hash' }] });
  lambda.on(ListFunctionsCommand).resolves({
    Functions: [
      { FunctionName: 'orders', FunctionArn: fnArn('orders'), Runtime: 'nodejs22.x', RevisionId: 'r1' },
      { FunctionName: 'payments', FunctionArn: fnArn('payments'), Runtime: 'nodejs22.x', RevisionId: 'r1' },
      { FunctionName: 'stage-orders', FunctionArn: fnArn('stage-orders'), Runtime: 'nodejs22.x', RevisionId: 'r1' },
      { FunctionName: 'legacy', FunctionArn: fnArn('legacy'), Runtime: 'python3.12', RevisionId: 'r1' },
    ],
  });
  lambda.on(UpdateFunctionConfigurationCommand).resolves({});
});

afterAll(() => {
  vi.unstubAllEnvs();
  setLayerZipForTests(undefined);
});

describe('AWS account routes', () => {
  it('reports setup issues', async () => {
    vi.stubEnv('IVY_INGEST_PUBLIC_URL', '');
    vi.stubEnv('IVY_AWS_PRINCIPAL_ARN', '');
    sts.on(GetCallerIdentityCommand).resolves({ Arn: 'arn:aws:sts::999999999999:assumed-role/ivy-api/i-123' });
    const body = await req(`${W}/setup`);
    expect(body.principal_arn).toBe('arn:aws:iam::999999999999:role/ivy-api');
    expect(body.events_url).toBe('https://ivy.example.com/api/aws/events');
    expect(body.issues).toHaveLength(2);
    expect(body.issues[0]).toContain('IVY_INGEST_PUBLIC_URL');
    expect(body.issues[1]).toContain('only the project of IVY_INGEST_API_KEY');
  });

  it('creates a pending connection with a unique external ID, download-only without the publish hook', async () => {
    const a = await connect();
    expect(a).toMatchObject({ quick_create_url: null, quick_create_error: null });
    expect((await req('/api/config')).aws).toEqual({ quick_create: false });
    const b = await req(`${W}/accounts`, json({ account_id: '210987654321', all_regions: true, stack_region: 'us-east-1', default_project: 'default' }));
    expect(a).toMatchObject({ status: 'pending', account_id: ACCOUNT_ID, regions: ['eu-west-1'], stack_region: 'eu-west-1', name: 'Prod' });
    // The account has no preselected project any more: a sent `default_project` is ignored.
    expect(b).not.toHaveProperty('default_project');
    expect(b).not.toHaveProperty('default_project_id');
    expect(a.external_id).toMatch(/^ivy-[0-9a-f]{32}$/);
    expect(a.external_id).not.toBe(b.external_id);
    expect(a.role_arn).toMatch(new RegExp(`^arn:aws:iam::${ACCOUNT_ID}:role/IvyTrace-[0-9a-f]{8}$`));
    expect(b).toMatchObject({ all_regions: true, regions: [], stack_region: 'us-east-1' });
  });

  it('validates input and rejects duplicate accounts', async () => {
    expect((await app.request(`${W}/accounts`, json({ account_id: '123' }))).status).toBe(400);
    expect((await app.request(`${W}/accounts`, json({ account_id: ACCOUNT_ID, regions: ['mars-1'] }))).status).toBe(400);
    await connect();
    expect((await app.request(`${W}/accounts`, json({ account_id: ACCOUNT_ID }))).status).toBe(409);
  });

  it('publishes the pre-filled template through the hook for a quick-create link without secrets', async () => {
    publishHook(`cat > "${'$'}{0%/*}/event.json"; echo '{"version":1,"result":{"url":"https://ivy-cfn.s3.amazonaws.com/t.yaml?X-Amz-Signature=abc","expires_at":"2099-01-01T00:00:00Z"}}'`);
    expect((await req('/api/config')).aws).toEqual({ quick_create: true });
    const a = await connect();
    const secret = (await mem.store.getAccount('default', a.id))!.event_secret;
    expect(a.quick_create_error).toBeNull();
    const url = new URL(a.quick_create_url);
    const params = new URLSearchParams(url.hash.split('?')[1]);
    expect(params.get('templateURL')).toBe('https://ivy-cfn.s3.amazonaws.com/t.yaml?X-Amz-Signature=abc');
    expect([...params.keys()].sort()).toEqual(['stackName', 'templateURL']);
    expect(a.quick_create_url).not.toContain(secret);
    expect(a.quick_create_url).not.toContain(a.external_id);
    // The hook got the connection's template with everything filled in.
    const { readFileSync } = await import('node:fs');
    const event = JSON.parse(readFileSync(path.join(hooks, 'event.json'), 'utf8'));
    expect(event.data.connection).toMatchObject({ id: a.id, account_id: ACCOUNT_ID, stack_name: a.stack_name });
    const tpl = parse(event.data.template);
    expect(tpl.Parameters.ExternalId.Default).toBe(a.external_id);
    expect(tpl.Parameters.EventSecret).toMatchObject({ Default: secret, NoEcho: true });
  });

  it('falls back to download-only with a message when the hook fails', async () => {
    publishHook('echo boom >&2; exit 1');
    const a = await connect();
    expect(a.quick_create_url).toBeNull();
    expect(a.quick_create_error).toContain('Publishing the template failed');
    publishHook(`echo '{"version":1,"result":{"url":"http://not-https"}}'`);
    clearQuickCreateCacheForTests();
    expect((await req(`${W}/accounts/${a.id}`)).quick_create_error).toContain('no https URL');
  });

  it('serves the pre-filled template for download', async () => {
    const a = await connect();
    expect(a.template_download_url).toMatch(/^\/api\/w\/default\/aws\/template\.yaml\?account=/);
    const res = await app.request(a.template_download_url);
    expect(res.headers.get('content-disposition')).toContain('attachment');
    const doc = parse(await res.text());
    expect(doc.Parameters.ExternalId.Default).toBe(a.external_id);
    expect(doc.Parameters.RoleName.Default).toBe(a.role_arn.split('/').pop());
    expect(doc.Parameters.TrustedPrincipalArn.Default).toBe('arn:aws:iam::999999999999:role/ivy');

    const generic = parse(await (await app.request(`${W}/template.yaml`)).text());
    expect(generic.Parameters.ExternalId.Default).toBeUndefined();
  });

  it('verifies and syncs, tracing nothing: functions are available, grouped by stack, and counted as new', async () => {
    const a = await connect();
    sts
      .on(AssumeRoleCommand)
      .rejectsOnce(Object.assign(new Error('not authorized to perform sts:AssumeRole'), { name: 'AccessDenied' }))
      .resolves(CREDS);
    const failed = await req(`${W}/accounts/${a.id}/verify`, { method: 'POST' });
    expect(failed).toMatchObject({ verified: false, account: { status: 'pending' } });
    expect(failed.account.error).toContain('not authorized');
    expect(failed.account.error).toContain('resource control policy may be blocking Ivy: exempt arn:aws:iam::999999999999:role/ivy');

    const ok = await req(`${W}/accounts/${a.id}/verify`, { method: 'POST' });
    expect(ok).toMatchObject({ verified: true, account: { status: 'connected', error: null } });
    await settle(a.id);
    expect(lambda.commandCalls(UpdateFunctionConfigurationCommand)).toHaveLength(0);

    const list = await req(`${W}/accounts`);
    expect(list.items[0].counts).toMatchObject({ traced: 0, available: 3, unsupported: 1, total: 4, new: 3 });

    const grouped = await req(`${W}/accounts/${a.id}/functions`);
    expect(grouped.groups.map((g: any) => [g.stack, g.region, g.counts.total, g.suggested_project])).toEqual([
      ['shop-prod', 'eu-west-1', 2, 'shop-prod'],
      ['shop-staging', 'eu-west-1', 1, 'shop-staging'],
      [null, null, 1, null],
    ]);
    expect(grouped.groups[0].functions[0]).toMatchObject({ name: 'orders', state: 'available', stack: 'shop-prod', new: true, project: null });

    const reviewed = await req(`${W}/accounts/${a.id}`, json({ reviewed: true }, 'PATCH'));
    expect(reviewed.counts.new).toBe(0);
  });

  it('traces a stack into a new project with a rule, after a dry run, and detaches when the rule goes', async () => {
    vi.stubEnv('IVY_SECRET_KEY', 'server-secret');
    const a = await connected();
    const preview = await req(`${W}/rules/dry-run`, json({ matcher: { stack: 'shop-prod' }, project: 'shop-prod' }));
    expect(preview).toMatchObject({ count: 2, summary: { trace: 2, unchanged: 0, excluded: 0, other: 0, unsupported: 0 } });
    expect(preview.items.map((i: any) => [i.function.name, i.outcome, i.project])).toEqual([
      ['orders', 'trace', 'shop-prod'],
      ['payments', 'trace', 'shop-prod'],
    ]);
    expect(await mem.store.listRules('default')).toEqual([]);

    const created = await app.request(`${W}/rules`, json({ matcher: { stack: 'shop-prod' }, new_project: { name: 'Shop (prod)', slug: 'shop-prod' } }));
    expect(created.status).toBe(201);
    const { rule, project } = (await created.json()) as Record<string, any>;
    expect(project).toMatchObject({ slug: 'shop-prod', name: 'Shop (prod)' });
    expect(rule).toMatchObject({ matcher: { stack: 'shop-prod', name: null }, project: 'shop-prod', enabled: true, position: 0 });
    await settle(a.id);
    const updated = lambda.commandCalls(UpdateFunctionConfigurationCommand).map((c) => c.args[0].input.FunctionName!.split(':').pop());
    expect(updated.sort()).toEqual(['orders', 'payments']);

    const grouped = await req(`${W}/accounts/${a.id}/functions`);
    expect(grouped.groups[0]).toMatchObject({ stack: 'shop-prod', counts: { traced: 2 }, rule: { id: rule.id, project: 'shop-prod' } });
    expect(grouped.groups[0].functions[0]).toMatchObject({ state: 'traced', project: 'shop-prod', source: 'rule', rule_id: rule.id });
    expect((await req(`${W}/functions?project=shop-prod`)).items).toHaveLength(2);

    // Once traced, the dry run reports them as unchanged.
    expect((await req(`${W}/rules/dry-run`, json({ matcher: { stack: 'shop-prod' }, project: 'shop-prod' }))).summary.unchanged).toBe(2);
    expect((await req(`${W}/rules`)).items).toHaveLength(1);

    lambda.on(ListFunctionsCommand).resolves({
      Functions: [
        { FunctionName: 'orders', FunctionArn: fnArn('orders'), Runtime: 'nodejs22.x', RevisionId: 'r2', Layers: [{ Arn: LAYER }], Environment: { Variables: IVY_ENV } },
      ],
    });
    lambda.resetHistory();
    expect(await req(`${W}/rules/${rule.id}`, { method: 'DELETE' })).toEqual({ deleted: true });
    await settle(a.id);
    expect(lambda.commandCalls(UpdateFunctionConfigurationCommand)[0].args[0].input).toMatchObject({ Layers: [], Environment: { Variables: {} } });
    expect((await req(`${W}/functions`)).items[0]).toMatchObject({ name: 'orders', state: 'available' });
  });

  it('validates rules', async () => {
    expect((await app.request(`${W}/rules`, json({ matcher: {} }))).status).toBe(400);
    expect((await app.request(`${W}/rules`, json({ matcher: { region: 'mars-1' } }))).status).toBe(400);
    expect((await app.request(`${W}/rules`, json({ matcher: { name: '*' }, project: 'nope' }))).status).toBe(400);
    expect((await app.request(`${W}/rules/dry-run`, json({ matcher: 'x' }))).status).toBe(400);
    expect((await app.request(`${W}/rules/rul_nope`, { method: 'DELETE' })).status).toBe(404);
    // Every rule names its project: there is no default project to fall back to.
    expect(await (await app.request(`${W}/rules`, json({ matcher: { name: '*' } }))).json()).toEqual({ error: 'project is required: every rule and traced function belongs to a project' });
    const a = (await req(`${W}/rules`, json({ matcher: { name: 'a-*' }, project: 'default' }))).rule;
    const b = (await req(`${W}/rules`, json({ matcher: { name: 'b-*' }, project: DEFAULT_PROJECT, enabled: false }))).rule;
    expect(a.project_id).toBe(DEFAULT_PROJECT);
    expect((await app.request(`${W}/rules/${a.id}`, json({ project: null }, 'PATCH'))).status).toBe(400);
    expect((await req(`${W}/rules/order`, json({ order: [b.id, a.id] }, 'PUT'))).items.map((r: any) => r.id)).toEqual([b.id, a.id]);
    expect(await req(`${W}/rules/${b.id}`, json({ enabled: true, matcher: { name: 'b-*', region: 'eu-west-1' } }, 'PATCH'))).toMatchObject({
      enabled: true,
      position: 0,
      matcher: { name: 'b-*', region: 'eu-west-1' },
    });
  });

  it('applies a manual choice per function: trace into a project, exclude, back to rules', async () => {
    const a = await connected();
    const put = (body: unknown) => req(`${W}/functions/${ACCOUNT_ID}/eu-west-1/orders`, json(body, 'PUT'));
    lambda.on(GetFunctionConfigurationCommand).resolves({ FunctionName: 'orders', FunctionArn: fnArn('orders'), Runtime: 'nodejs22.x', RevisionId: 'r2' });

    const on = await put({ mode: 'trace', project: 'default' });
    expect(on).toMatchObject({ applied: true, function: { state: 'traced', project: 'default', source: 'manual', manual: { mode: 'trace', project: 'default' } } });
    expect(lambda.commandCalls(UpdateFunctionConfigurationCommand)[0].args[0].input).toMatchObject({ Layers: [LAYER], Environment: { Variables: IVY_ENV } });

    lambda.on(GetFunctionConfigurationCommand).resolves({
      FunctionName: 'orders', FunctionArn: fnArn('orders'), Runtime: 'nodejs22.x', RevisionId: 'r3', Layers: [{ Arn: LAYER }], Environment: { Variables: IVY_ENV },
    });
    lambda.resetHistory();
    expect(await put({ mode: 'exclude' })).toMatchObject({ applied: true, function: { state: 'opted_out', source: 'manual', manual: { mode: 'exclude' } } });
    expect(lambda.commandCalls(UpdateFunctionConfigurationCommand)[0].args[0].input).toMatchObject({ Layers: [], Environment: { Variables: {} } });

    // A full sync keeps it excluded, even with a catch-all rule.
    await req(`${W}/rules`, json({ matcher: { name: '*' }, project: 'default' }));
    await settle(a.id);
    const fns = (await req(`${W}/functions`)).items;
    expect(fns.find((f: any) => f.name === 'orders')).toMatchObject({ state: 'opted_out' });
    expect(fns.find((f: any) => f.name === 'payments')).toMatchObject({ state: 'traced', source: 'rule' });

    lambda.on(GetFunctionConfigurationCommand).resolves({ FunctionName: 'orders', FunctionArn: fnArn('orders'), Runtime: 'nodejs22.x', RevisionId: 'r4' });
    expect(await put({ mode: 'rules' })).toMatchObject({ function: { state: 'traced', source: 'rule', manual: null } });
    expect((await app.request(`${W}/functions/${ACCOUNT_ID}/eu-west-1/orders`, json({ mode: 'off' }, 'PUT'))).status).toBe(400);
    expect((await app.request(`${W}/functions/${ACCOUNT_ID}/eu-west-1/orders`, json({ mode: 'trace' }, 'PUT'))).status).toBe(400);
    expect((await app.request(`${W}/functions/000000000000/eu-west-1/orders`, json({ mode: 'exclude' }, 'PUT'))).status).toBe(404);
  });

  it('force-installs over another tracer, keeps force across choices, and hands the wrapper back on exclude', async () => {
    await connected();
    const LUMIGO = '/opt/lumigo_wrapper';
    const lumigo = { FunctionName: 'orders', FunctionArn: fnArn('orders'), Runtime: 'nodejs22.x' as const, RevisionId: 'r2', Environment: { Variables: { AWS_LAMBDA_EXEC_WRAPPER: LUMIGO } } };
    const forced = { ...lumigo, RevisionId: 'r3', Layers: [{ Arn: LAYER }], Environment: { Variables: { ...IVY_ENV, IVY_PREVIOUS_EXEC_WRAPPER: LUMIGO } } };
    const force = (body: unknown) => req(`${W}/functions/${ACCOUNT_ID}/eu-west-1/orders/force`, json(body));
    const put = (body: unknown) => req(`${W}/functions/${ACCOUNT_ID}/eu-west-1/orders`, json(body, 'PUT'));

    lambda.on(GetFunctionConfigurationCommand).resolves(lumigo);
    expect(await put({ mode: 'trace', project: 'default' })).toMatchObject({
      function: { state: 'conflict', conflict: 'wrapper', wrapper: LUMIGO, tracer: 'Lumigo', force: false },
    });
    expect(lambda.commandCalls(UpdateFunctionConfigurationCommand)).toHaveLength(0);

    expect(await force({ force: true })).toMatchObject({
      applied: true,
      function: { state: 'traced', conflict: null, wrapper: LUMIGO, tracer: 'Lumigo', force: true, manual: { mode: 'trace', project: 'default' } },
    });
    expect(lambda.commandCalls(UpdateFunctionConfigurationCommand)[0].args[0].input.Environment).toEqual({ Variables: { ...IVY_ENV, IVY_PREVIOUS_EXEC_WRAPPER: LUMIGO } });

    lambda.on(GetFunctionConfigurationCommand).resolves(forced);
    expect(await put({ mode: 'rules' })).toMatchObject({ function: { force: true, manual: null } });
    expect(mem.settings.get(`default/${ACCOUNT_ID}/eu-west-1/orders`)).toMatchObject({ mode: '', force: true });

    lambda.resetHistory();
    expect(await put({ mode: 'exclude' })).toMatchObject({ function: { state: 'opted_out', force: false } });
    expect(lambda.commandCalls(UpdateFunctionConfigurationCommand)[0].args[0].input.Environment).toEqual({ Variables: { AWS_LAMBDA_EXEC_WRAPPER: LUMIGO } });

    expect((await app.request(`${W}/functions/${ACCOUNT_ID}/eu-west-1/orders/force`, json({}))).status).toBe(400);
    expect((await app.request(`${W}/functions/${ACCOUNT_ID}/nowhere/orders/force`, json({ force: true }))).status).toBe(400);
    expect((await app.request(`${W}/functions/000000000000/eu-west-1/orders/force`, json({ force: true }))).status).toBe(404);
  });

  it("can't force a function of another workspace's account", async () => {
    await connected();
    const other = await testWorkspace('Other', 'other');
    const res = await (await appFor(other)).request(`/api/w/other/aws/functions/${ACCOUNT_ID}/eu-west-1/orders/force`, json({ force: true }));
    expect(res.status).toBe(404);
    expect([...mem.settings.values()]).toEqual([]);
    expect(lambda.commandCalls(GetFunctionConfigurationCommand)).toHaveLength(0);
  });

  it('traces selected functions in bulk', async () => {
    const a = await connected();
    const res = await app.request(
      `${W}/functions/bulk`,
      json({ mode: 'trace', project: 'default', functions: ['orders', 'stage-orders'].map((name) => ({ account_id: ACCOUNT_ID, region: 'eu-west-1', name })) }),
    );
    expect(res.status).toBe(202);
    await settle(a.id);
    const states = Object.fromEntries((await req(`${W}/functions`)).items.map((f: any) => [f.name, f.state]));
    expect(states).toEqual({ orders: 'traced', payments: 'available', 'stage-orders': 'traced', legacy: 'unsupported' });
  });

  it('updates regions and deletes with detach', async () => {
    const a = await connected();
    const patched = await req(`${W}/accounts/${a.id}`, json({ regions: ['eu-west-1', 'us-east-1'] }, 'PATCH'));
    expect(patched.regions).toEqual(['eu-west-1', 'us-east-1']);
    await settle(a.id);

    const res = await req(`${W}/accounts/${a.id}`, { method: 'DELETE' });
    expect(res).toMatchObject({ deleted: true, detached: true });
    expect((await req(`${W}/accounts`)).items).toEqual([]);
    expect((await req(`${W}/functions`)).items).toEqual([]);
    expect((await app.request(`${W}/accounts/${a.id}`)).status).toBe(404);
  });

  it('turns throttle polling off and on, and reports a missing permission', async () => {
    const a = await connect();
    expect(a).toMatchObject({ throttle_metrics: true, throttle_status: null });
    // Only traced functions are polled: a rule traces everything into one project.
    await req(`${W}/rules`, json({ matcher: { name: '*' }, project: 'default' }));
    cloudwatch.on(GetMetricDataCommand).rejects(Object.assign(new Error('not authorized to perform: cloudwatch:GetMetricData'), { name: 'AccessDenied' }));
    await app.request(`${W}/accounts/${a.id}/verify`, { method: 'POST' });
    await settle(a.id);
    const after = await (await app.request(`${W}/accounts/${a.id}`)).json();
    expect(after).toMatchObject({ status: 'connected', throttle_status: 'missing_permission' });

    const off = await (await app.request(`${W}/accounts/${a.id}`, { ...json({ throttle_metrics: false }), method: 'PATCH' })).json();
    expect(off.throttle_metrics).toBe(false);
    await settle(a.id);
    const bad = await app.request(`${W}/accounts/${a.id}`, { ...json({ throttle_metrics: 'no' }), method: 'PATCH' });
    expect(bad.status).toBe(400);
  });

  it('accepts EventBridge events only with the connection secret', async () => {
    const a = await connected();
    const secret = (await mem.store.getAccount('default', a.id))!.event_secret;
    const event = { account: ACCOUNT_ID, region: 'eu-west-1', 'detail-type': 'AWS API Call via CloudTrail' };

    expect((await app.request('/api/aws/events', json(event))).status).toBe(401);
    const wrongAccount = { ...json({ ...event, account: '000000000000' }), headers: { 'content-type': 'application/json', 'x-ivy-event-secret': secret } };
    expect((await app.request('/api/aws/events', wrongAccount)).status).toBe(403);

    lambda.resetHistory();
    const ok = await app.request('/api/aws/events', { ...json(event), headers: { 'content-type': 'application/json', 'x-ivy-event-secret': secret } });
    expect(ok.status).toBe(202);
    await settle(a.id);
    expect(lambda.commandCalls(ListFunctionsCommand).length).toBeGreaterThan(0);
  });

  it('syncs only the function an event names, and ignores failed calls and calls by its own role', async () => {
    const a = await connected();
    const stored = (await mem.store.getAccount('default', a.id))!;
    const post = async (detail: Record<string, unknown>, region = 'eu-west-1', resources?: string[]) => {
      const init = { ...json({ account: ACCOUNT_ID, region, detail, resources }), headers: { 'content-type': 'application/json', 'x-ivy-event-secret': stored.event_secret } };
      const res = await app.request('/api/aws/events', init);
      await settle(a.id);
      return (await res.json()) as Record<string, unknown>;
    };
    lambda.on(GetFunctionConfigurationCommand).resolves({ FunctionName: 'orders', FunctionArn: fnArn('orders'), Runtime: 'nodejs22.x', RevisionId: 'r2' });
    lambda.resetHistory();

    expect(await post({ errorCode: 'AccessDenied', requestParameters: { functionName: 'orders' } })).toMatchObject({ ignored: 'failed call' });
    const own = { userIdentity: { sessionContext: { sessionIssuer: { arn: stored.role_arn } } }, requestParameters: { functionName: 'orders' } };
    expect(await post(own)).toMatchObject({ ignored: "Ivy's own call" });
    expect(await post({ requestParameters: { functionName: 'orders' } }, 'us-east-1')).toMatchObject({ ignored: 'region not synced' });
    expect(lambda.calls()).toHaveLength(0);

    expect(await post({ requestParameters: { functionName: fnArn('orders') }, responseElements: { functionName: 'orders' } })).toMatchObject({ accepted: true });
    expect(lambda.commandCalls(GetFunctionConfigurationCommand).map((c) => c.args[0].input.FunctionName)).toEqual(['orders']);
    expect(lambda.commandCalls(ListFunctionsCommand)).toHaveLength(0);

    lambda.resetHistory();
    const state = { action: 'UpdateFunctionConfiguration', state: 'Active', lastUpdateStatus: 'Successful' };
    expect(await post(state, 'eu-west-1', [`${fnArn('orders')}:3`])).toMatchObject({ accepted: true });
    expect(lambda.commandCalls(GetFunctionConfigurationCommand).map((c) => c.args[0].input.FunctionName)).toEqual(['orders']);
    expect(lambda.commandCalls(ListFunctionsCommand)).toHaveLength(0);
  });

  it('removes a deleted function without syncing the region, and leaves it when only a version was deleted', async () => {
    const a = await connected();
    const secret = (await mem.store.getAccount('default', a.id))!.event_secret;
    const post = async (resource: string) => {
      const event = { account: ACCOUNT_ID, region: 'eu-west-1', 'detail-type': 'Event Function Version Deleted', resources: [resource], detail: { action: 'DeleteFunction' } };
      const res = await app.request('/api/aws/events', { ...json(event), headers: { 'content-type': 'application/json', 'x-ivy-event-secret': secret } });
      await settle(a.id);
      return (await res.json()) as Record<string, unknown>;
    };
    const names = async () => (await mem.store.listFunctions('default', ACCOUNT_ID)).map((f) => f.function_name);
    expect(await names()).toContain('orders');
    lambda.on(GetFunctionConfigurationCommand).rejects(Object.assign(new Error('Function not found'), { name: 'ResourceNotFoundException' }));
    lambda.resetHistory();

    expect(await post(`${fnArn('orders')}:3`)).toMatchObject({ ignored: 'version deleted' });
    expect(lambda.calls()).toHaveLength(0);
    expect(await names()).toContain('orders');

    expect(await post(fnArn('orders'))).toMatchObject({ accepted: true });
    expect(await names()).not.toContain('orders');
    expect(lambda.commandCalls(ListFunctionsCommand)).toHaveLength(0);
  });

  it('stops acting on events for a function that keeps sending them', async () => {
    const a = await connected();
    const secret = (await mem.store.getAccount('default', a.id))!.event_secret;
    const post = async (name: string) => {
      const event = { account: ACCOUNT_ID, region: 'eu-west-1', 'detail-type': 'Event Function Version Updated', resources: [fnArn(name)], detail: { action: 'UpdateFunctionConfiguration' } };
      const res = await app.request('/api/aws/events', { ...json(event), headers: { 'content-type': 'application/json', 'x-ivy-event-secret': secret } });
      await settle(a.id);
      return (await res.json()) as Record<string, unknown>;
    };
    lambda.on(GetFunctionConfigurationCommand).resolves({ FunctionName: 'orders', FunctionArn: fnArn('orders'), Runtime: 'nodejs22.x', RevisionId: 'r2' });
    lambda.resetHistory();

    for (let i = 0; i < 6; i++) expect(await post('orders')).toMatchObject({ accepted: true });
    const calls = lambda.calls().length;
    for (let i = 0; i < 3; i++) expect(await post('orders')).toMatchObject({ accepted: false, ignored: 'too many events' });
    expect(lambda.calls()).toHaveLength(calls);
    expect(await post('payments')).toMatchObject({ accepted: true });
  });
});
