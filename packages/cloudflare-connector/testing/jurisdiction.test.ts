/** Metrics name a bucket outside the default jurisdiction `eu_name` (R2 documentation, "Querying buckets with jurisdiction restriction"). */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRegistry, type Operation } from '../index.ts';
import { json } from './mock-cloudflare.ts';
import { ConnectorWorld, entriesOf, targetOf } from './world.ts';

/** An extension like the metric reads of observations/, with a jurisdiction. */
const metric = (change: Partial<Operation> = {}): Operation => ({
  id: 'x.r2.storage', product: 'Analytics', title: 'Storage', description: 'Reads the storage of a bucket.', effect: 'read', idempotent: true, risk: 'metadata', approval: 'none', capability: 'cloudflare.read', scope: 'account',
  // Any group that the synthetic credential holds.
  permission: { anyOf: ['Workers Scripts Read'], basis: 'documentation' }, entitlement: 'All plans.', docs: 'https://developers.cloudflare.com/r2/platform/metrics-analytics/', pagination: { style: 'none' },
  request: { protocol: 'graphql', document: 'query ($scope: string!, $resource: string!) { viewer { accounts(filter: { accountTag: $scope }) { rows: r2StorageAdaptiveGroups(limit: 1, filter: { bucketName: $resource }) { max { payloadSize } dimensions { bucketName } } } } }', variables: { scope: '{account_id}', resource: '{resource}' } },
  input: { resource: { type: 'resource', kind: 'r2', as: 'name', param: 'resource', description: 'The bucket.', prefixed: true }, jurisdiction: { type: 'jurisdiction', param: 'jurisdiction', optional: true, description: 'The jurisdiction.' } } as Operation['input'],
  result: { shape: 'list', at: 'data.viewer.accounts.0.rows', fields: { bucket: { type: 'ref', from: 'dimensions.bucketName', kind: 'r2', by: 'name', prefixed: true }, bytes: { type: 'number', from: 'max.payloadSize' } } },
  ...change,
});
function open(scope: 'named' | '*') {
  const w = new ConnectorWorld();
  const { connector } = w.connect({ registry: createRegistry([metric()]), targets: (a) => { const t = targetOf(a, 'main', 'alpha-read', ['api', 'web']); return [{ ...t, r2Jurisdictions: ['default', 'eu'], resources: { ...t.resources, r2: scope === '*' ? '*' : entriesOf(a, 'r2', ['api', 'web', 'eu-alpha'], ['default', 'eu']) } }]; }, grant: { capabilities: ['cloudflare.read'], resources: [{ type: 'tool', id: 'cloudflare/project-a/x.r2.storage:main' }] } });
  let echo = (asked: string) => asked;
  w.mock.fault = (r) => (r.protocol === 'graphql' ? json({ data: { viewer: { accounts: [{ rows: [{ max: { payloadSize: 5 }, dimensions: { bucketName: echo(String(r.variables['resource'])) } }] }] } }, errors: null }) : undefined);
  const read = async (resource: string, jurisdiction?: string) => { const n = w.mock.sent.length, a = await connector.invoke('x.r2.storage', { target: 'main', resource, ...(jurisdiction ? { jurisdiction } : {}) }); return [a.ok ? a.data.items[0]?.['bucket'] : a.code, w.mock.sent[n]?.query?.['resource'] ?? null]; };
  return { read, answerWith: (f: typeof echo) => { echo = f; } };
}

test('a metric names the bucket of the jurisdiction that was asked for, and the caller sees the plain name', async () => {
  for (const scope of ['named', '*'] as const) {
    const { read } = open(scope);
    assert.deepEqual([await read('api'), await read('api', 'default'), await read('api', 'eu')], [['api', 'api'], ['api', 'api'], ['api', 'eu_api']], scope);
    for (const j of ['us', 'fedramp', 'fedramp-high']) assert.deepEqual(await read('api', j), ['NOT_AVAILABLE', null], 'not in the profile, so nobody asks');
    // Nobody reaches another jurisdiction through the name.
    for (const name of ['eu_api', 'us_api', 'fedramp-high_api']) for (const j of [undefined, 'eu']) assert.deepEqual(await read(name, j), ['NOT_AVAILABLE', null], `${scope} ${name}`);
  }
  assert.deepEqual(await open('named').read('eu-alpha'), ['NOT_AVAILABLE', null]);
});

test('an answer about a bucket of the same name elsewhere is discarded', async () => {
  for (const scope of ['named', '*'] as const) for (const [j, answer] of [['eu', 'api'], ['eu', 'us_api'], ['eu', 'eu_us_api'], ['default', 'eu_api'], ['eu', '_api']] as const) {
    const s = open(scope);
    s.answerWith(() => answer);
    assert.equal((await s.read('api', j))[0], 'RESPONSE_SCOPE', `${scope} ${j} ${answer}`);
  }
  const s = open('named');
  s.answerWith(() => 'eu_other');
  assert.equal((await s.read('api', 'eu'))[0], 'RESPONSE_SCOPE');
});

test('the prefix is only for bucket names in a query that selects a jurisdiction', () => {
  const { resource, jurisdiction } = metric().input as unknown as Record<string, object>;
  const bad: [string, Partial<Operation>][] = [
    ['without a jurisdiction', { input: { resource } as never }],
    ['another kind', { input: { resource: { ...resource, kind: 'kv' }, jurisdiction } as never }],
    ['a field alone', { input: { resource: { ...resource, prefixed: undefined } } as never }],
  ];
  for (const [what, change] of bad) assert.throws(() => createRegistry([JSON.parse(JSON.stringify(metric(change))) as Operation]), { code: 'OPERATION_INVALID' }, what);
});
