/**
 * Runs the whole programme of live reads against the mock: refusals, read, evidence, revocation, replay
 * and signed records. It uses no network, no account and no real key. The result qualifies nothing.
 *
 *   node packages/cloudflare-connector/tools/rehearse.ts [operation ...]
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { digestOf, toUtc, type Sha256Digest } from '../contracts.ts';
import { INTERFACE_VERSION, type Item } from '../architecture/types.ts';
import { sampleInput } from '../testing/cases.ts';
import { json } from '../testing/mock-cloudflare.ts';
import { ConnectorWorld, targetOf, type Setup } from '../testing/world.ts';
import { EXTRACT, type Extract } from './openapi.ts';
import { programme, type Entry, type Observation } from './programme.ts';
import { project, publicKeyText, signRecord, type Ledger, type ReceiptRecord, type Report, type Trust } from './qualification.ts';
import { bundleDigest, callerOf, observe, operationOf, verify, type Bundle, type Step } from './replay.ts';

export type Rehearsed = { operation: string; observationDigest: Sha256Digest; bundle: Bundle; /** Codes of the calls that must be refused before the read, and the requests they caused. */ refused: string[]; refusedRequests: number; afterRevocation: string; requests: number; writes: number; failure: { code: string; requests: number } };
export const plan = (): Entry[] => programme(JSON.parse(readFileSync(EXTRACT, 'utf8')) as Extract);

export async function rehearseOne(e: Entry, o: Observation): Promise<Rehearsed> {
  const w = new ConnectorWorld({ extra: 30 }), { op } = operationOf(e.operation), input = sampleInput(op) as Item, isHost = e.audience === 'host', exact = e.scope.approval === 'exact';
  // Paging shows only where the test account belongs to the project as a whole.
  const targets: Setup['targets'] = (a) => [{ ...targetOf(a, 'main', isHost ? 'alpha-posture' : 'alpha-read', o.profile === 'every' ? '*' : ['api', 'web']), ...(isHost ? { accountWide: true as const } : {}) }];
  // An exact read is never in a standing grant, so there the grant names other reads.
  const base: Setup = { ...(exact ? {} : { operations: [op.id] }), targets };
  const names = Object.entries(op.input).flatMap(([n, p]) => (p.type === 'resource' ? [n] : []));
  const foreign: Item[] = [{ ...input, target: 'other' }, { ...input, accountId: w.beta.id }, ...(o.profile === 'every' ? [] : names.map((n) => ({ ...input, [n]: 'only-beta' }))), ...(op.scope === 'zone' ? [{ ...input, zone: 'beta.example' }] : [])];
  const steps: Step[] = o.steps.map((s) => ({ input: { ...input, ...(s.pageSize === null ? {} : { pageSize: s.pageSize }) }, next: s.next }));
  const refused: string[] = [], profile = isHost ? w.hostReader(base).profile : w.connect(base).profile;
  let revoke = (): void => {}, after = callerOf(isHost ? w.hostReader(base).reader : w.connect(base).connector);
  const bundle = await observe(op.id, steps, { profile, transport: w.mock, open: (transport) => {
    const s: Setup = { ...base, host: { rest: transport, graphql: transport } };
    if (exact) { const { connector } = w.approve(profile, op.id, input, undefined, undefined, 1, s); after = callerOf(connector); return connector; }
    const made = isHost ? w.hostReader(s) : w.connect(s);
    revoke = () => { w.security.revoke({ type: 'grant', id: made.grant.id }); };
    const reader = 'reader' in made ? made.reader : made.connector;
    after = callerOf(reader);
    return reader;
  } }, { key: randomBytes(32), synthetic: true });
  const requests = w.mock.sent.length;
  revoke();
  // An exact approval is used up by the read, so nothing has to be revoked.
  const last = await after(op.id, input);
  const denied = callerOf(isHost ? w.hostReader(base).reader : w.connect(base).connector);
  for (const f of foreign) { const a = await denied(op.id, f); refused.push(a.seen.ok ? 'OK' : String(a.seen.code)); }
  const refusedRequests = w.mock.sent.length - requests;
  w.mock.fault = () => json({}, 503);
  const failureReader = exact ? w.approve(profile, op.id, input).connector : isHost ? w.hostReader(base).reader : w.connect(base).connector;
  const beforeFailure = w.mock.sent.length;
  const failure = await callerOf(failureReader)(op.id, input);
  return { operation: op.id, observationDigest: digestOf(o), bundle, refused, refusedRequests, afterRevocation: String(last.seen.code), requests, writes: w.mock.writes.length,
    failure: { code: failure.seen.ok ? 'OK' : String(failure.seen.code), requests: w.mock.sent.length - beforeFailure } };
}

/** Synthetic people with keys of their own, and one signed record for each step. Signed for `fixture`, so the published ledger refuses them. */
export function fixtureLedger(entries: readonly Entry[], done: readonly Rehearsed[]): { ledger: Ledger; trust: Trust; receipts: ReceiptRecord[] } {
  const start = Date.parse('2027-01-10T09:00:00.000Z'), at = (minutes: number): string => toUtc(start + minutes * 60_000);
  const [owner, operator, validator] = [1, 2, 3].map(() => generateKeyPairSync('ed25519').privateKey) as [ReturnType<typeof generateKeyPairSync>['privateKey'], ReturnType<typeof generateKeyPairSync>['privateKey'], ReturnType<typeof generateKeyPairSync>['privateKey']];
  const trust: Trust = { schemaVersion: '1.0.0', references: 'https://github.com/AxalNetwork/model/', maxAgeDays: 180, keys: ([['owner', owner], ['operator', operator], ['validator', validator]] as const).map(([role, key]) => ({ keyId: `${role}-key`, holder: `synthetic-${role}`, role, publicKey: publicKeyText(key), validFrom: at(-60), validUntil: at(100_000), revoked: false })) };
  const scopeDigest = digestOf(['a synthetic account', randomBytes(16).toString('hex')]), reference = 'https://github.com/AxalNetwork/model/issues/63';
  const used = done.map((d) => ({ d, e: entries.find((e) => e.operation === d.operation) as Entry }));
  const approval = signRecord({ kind: 'approval', signedBy: 'owner-key', at: at(0), operations: [...new Set(used.map(({ e }) => e))].map((e) => ({ operation: e.operation, operationDigest: e.operationDigest })), scopeDigest, operator: 'synthetic-operator', notBefore: at(1), notAfter: at(600), maxRequests: [...new Set(used.map(({ e }) => e))].reduce((n, e) => n + e.budget.limit, 0), reference }, owner, 'fixture');
  const receipts = used.map(({ d, e }) => signRecord({ kind: 'receipt', signedBy: 'operator-key', at: at(2), approval: digestOf(approval.record), operation: e.operation, operationDigest: e.operationDigest, interfaceVersion: INTERFACE_VERSION, toolPin: e.toolPin, connectorCommit: '0'.repeat(40), caller: e.audience === 'host' ? 'host' : 'code', scopeDigest, outcome: d.bundle.seen.every((s) => s.ok) ? 'passed' : 'failed', requests: d.requests, evidenceDigest: bundleDigest(d.bundle), reference }, operator, 'fixture'));
  const validations = receipts.map(({ record }) => signRecord({ kind: 'validation', signedBy: 'validator-key', at: at(3), receipt: digestOf(record), evidenceDigest: record.evidenceDigest, verdict: 'accepted' }, validator, 'fixture'));
  return { ledger: { schemaVersion: '3.0.0', asOf: at(4), records: [approval, ...receipts, ...validations] }, trust, receipts: receipts.map((r) => r.record) };
}

export async function rehearse(wanted: readonly string[] = []): Promise<{ done: Rehearsed[]; report: Report }> {
  const entries = plan(), done: Rehearsed[] = [];
  for (const id of wanted) if (!entries.some((e) => e.operation === id)) throw new Error(`there is no operation ${id}`);
  for (const e of entries) if (!wanted.length || wanted.includes(e.operation)) for (const o of e.observations) done.push(await rehearseOne(e, o));
  const { ledger, trust, receipts } = fixtureLedger(entries, done);
  for (const [i, d] of done.entries()) await verify(JSON.parse(JSON.stringify(d.bundle)), receipts[i] as ReceiptRecord, 'fixture');
  return { done, report: project(ledger, trust, { mode: 'fixture' }) };
}

/** Stable, shareable rows. The synthetic replay bundles and their signed receipts stay out of this report. */
export function offlineMatrix(entries: readonly Entry[], done: readonly Rehearsed[]) {
  const rows = [...entries].sort((a, b) => a.operation < b.operation ? -1 : 1).map((e) => {
    const runs = done.filter((r) => r.operation === e.operation);
    const expectedSteps = new Map(e.observations.map((observation) => [digestOf(observation), observation.steps.length]));
    const expected = [...expectedSteps.keys()].sort();
    const replayed = runs.map((r) => r.observationDigest).sort();
    const complete = expected.length === replayed.length && expected.every((key, index) => key === replayed[index])
      && runs.every((r) => r.bundle.synthetic && r.bundle.operationDigest === e.operationDigest && r.bundle.interfaceVersion === INTERFACE_VERSION);
    const authorized = runs.filter((r) => r.bundle.seen.length === expectedSteps.get(r.observationDigest) && r.bundle.seen.every((s) => s.ok)
      && r.requests > 0 && r.requests === r.bundle.exchanges.length && r.requests <= r.bundle.seen.length).length;
    const refused = runs.reduce((n, r) => n + r.refused.length + 1, 0);
    const refusalRequests = runs.reduce((n, r) => n + r.refusedRequests, 0);
    const writes = runs.reduce((n, r) => n + r.writes, 0);
    const failures = runs.filter((r) => r.failure.code === 'PROVIDER_UNAVAILABLE' && r.failure.requests === 1).length;
    const safeRefusals = runs.every((r) => r.refused.length >= 2 && r.refused.every((c) => ['NOT_AVAILABLE', 'INPUT_INVALID'].includes(c)) && ['AUTHORITY_ENDED', 'NOT_AVAILABLE'].includes(r.afterRevocation));
    const passed = complete && authorized === runs.length && failures === runs.length && writes === 0 && refusalRequests === 0 && safeRefusals;
    return { operation: e.operation, surface: e.audience, operationDigest: e.operationDigest, toolPin: e.toolPin, expected: e.observations.length,
      observations: runs.length, authorized, refused, failures, readRequests: runs.reduce((n, r) => n + r.requests, 0), refusalRequests, writes,
      failureRequests: runs.reduce((n, r) => n + r.failure.requests, 0), state: passed ? 'passed' as const : 'incomplete' as const, live: 'unverified' as const };
  });
  const body = { schemaVersion: 'axal.cloudflare.offline-matrix/1' as const, evidence: 'synthetic' as const, interfaceVersion: INTERFACE_VERSION, rows };
  return { ...body, digest: digestOf(body) };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const args = process.argv.slice(2);
  const asMatrix = args[0] === '--matrix';
  const { done, report } = await rehearse(asMatrix ? args.slice(1) : args);
  if (asMatrix) {
    const matrix = offlineMatrix(plan(), done);
    console.log(JSON.stringify(matrix, null, 2));
    if (matrix.rows.some((row) => row.state !== 'passed')) process.exitCode = 1;
  } else {
    for (const d of done) console.log(`${d.operation}: ${d.bundle.seen.every((s) => s.ok) ? 'read' : 'FAILED'} with ${d.requests} requests, ${d.refused.length} calls refused with ${d.refusedRequests}, after the end ${d.afterRevocation}, replay equal${d.bundle.seen.some((s) => s.code === 'NO_SECOND_PAGE') ? ', NO SECOND PAGE' : ''}`);
    console.log(`\nSYNTHETIC. ${report.counts.all.qualified} of ${new Set(done.map((d) => d.operation)).size} went through every step against the mock. This qualifies nothing: no client and no model was involved, and the published state is in docs/qualification-matrix.md.`);
    if (done.some((d) => d.refusedRequests > 0 || d.writes > 0 || d.refused.includes('OK') || d.failure.code !== 'PROVIDER_UNAVAILABLE')) process.exitCode = 1;
  }
}
