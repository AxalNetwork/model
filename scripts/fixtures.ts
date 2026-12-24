/** Writes or checks fixtures/contracts/v1: every contract's accepted and refused examples. */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { CONTRACT_KINDS, digestOf, recordDigest, sha256, validateRecord } from '../src/shared/index.ts';
import { PROJECT, valid } from '../test/support/records.ts';

type Fixture = { name: string; expect: string; value: unknown };
type Json = Record<string, unknown>;
const DIR = new URL('../fixtures/contracts/v1/', import.meta.url);
const reseal = (record: Json, change: Json): Json => { const next = { ...record, ...change }; return { ...next, digest: recordDigest(next) }; };

const REQUIRED_FIELD = { Task: 'objective', SourceRef: 'rights', Claim: 'evidenceState', Decision: 'outcome', OperationReceipt: 'status', Review: 'verdict' } as const;
const TAMPER = { Task: { title: 'Another title' }, SourceRef: { locator: 'github:AxalNetwork/other' }, Claim: { statement: 'Another statement.' }, Decision: { actions: ['task.run', 'task.publish'] }, OperationReceipt: { exitCode: 1 }, Review: { limitations: [] } } as const;
const extra: Record<string, Json[]> = {
  Task: [{ $: 'escaping-path', readPaths: ['../outside'] }, { $: 'question-with-writes', taskType: 'question' }],
  SourceRef: [{ $: 'observed-without-digest', contentDigest: null }, { $: 'revoked-but-observed', rights: 'revoked' }],
  Claim: [{ $: 'verified-without-source', evidenceState: 'verified', links: [] }, { $: 'tool-output-as-verified', basis: 'tool_output', evidenceState: 'verified' }],
  Decision: [{ $: 'tool-approves', actor: { type: 'tool', id: 'tool:test-runner', profile: null } }, { $: 'approval-without-expiry', expiresAt: null }],
  OperationReceipt: [{ $: 'success-without-output', outputDigest: null }, { $: 'skipped-as-observed', status: 'skipped', error: { code: 'TOOL_MISSING', message: 'Not run.', retryable: false } }],
  Review: [{ $: 'accepted-with-skipped-check', checks: [{ name: 'x', status: 'skipped', receipt: null }] }, { $: 'accepted-without-checks', checks: [] }],
};

const fixtures: Fixture[] = [];
for (const kind of CONTRACT_KINDS) {
  const good = valid[kind]() as unknown as Json;
  const add = (name: string, expect: string, value: unknown): void => { fixtures.push({ name: `${kind}.${name}`, expect, value }); };
  add('valid', 'OK', good);
  const { [REQUIRED_FIELD[kind]]: _gone, ...missing } = good;
  add('missing-field', 'SCHEMA_INVALID', reseal(missing, {}));
  add('unexpected-field', 'SCHEMA_INVALID', reseal(good, { grantsProductionAccess: true }));
  add('wrong-project', 'PROJECT_MISMATCH', reseal(good, { project: 'another-project' }));
  add('tampered', 'DIGEST_MISMATCH', { ...good, ...TAMPER[kind] });
  add('future-version', 'UNSUPPORTED_SCHEMA_VERSION', reseal(good, { schemaVersion: '2.0.0' }));
  for (const { $, ...change } of extra[kind] ?? []) add(String($), 'SCHEMA_INVALID', reseal(good, change));
}
// Built from parts so the public-data check does not flag this file. The value is not a real credential.
const fakeKey = ['AKIA', 'EXAMPLE0'.repeat(2)].join('');
for (const [name, expect, kind, change] of [
  ['Task.contains-credential', 'SECRET_DETECTED', 'Task', { objective: `Use ${fakeKey}` }],
  ['Task.impossible-date', 'SEMANTIC_INVALID', 'Task', { deadline: '2027-02-30T00:00:00.000Z' }],
  ['Decision.self-approval', 'SEMANTIC_INVALID', 'Decision', { requestedBy: 'human:approver-1' }],
  ['Review.self-review', 'SEMANTIC_INVALID', 'Review', { authorId: 'agent:reviewer-1' }],
  ['OperationReceipt.unsettled-as-zero', 'SEMANTIC_INVALID', 'OperationReceipt', { cost: { currency: 'USD', state: 'unresolved', reservedMicros: 5, billedMicros: 0 } }],
] as const) fixtures.push({ name, expect, value: reseal(valid[kind]() as unknown as Json, change) });

let failed = false;
const complain = (message: string): void => { failed = true; console.error(message); };
const files = new Map<string, string>();
const manifest: Record<string, { expect: string; digest: string }> = {};
for (const f of fixtures) {
  const result = validateRecord(f.value, { project: PROJECT });
  const got = result.ok ? 'OK' : (result.issues[0]?.code ?? 'none');
  if (got !== f.expect) complain(`${f.name}: expected ${f.expect}, got ${got}`);
  // The one secret-shaped example stays out of the files on purpose; its digest is still recorded.
  if (f.expect !== 'SECRET_DETECTED') files.set(`${f.name}.json`, `${JSON.stringify(f.value, null, 2)}\n`);
  manifest[f.name] = { expect: f.expect, digest: digestOf(f.value) };
}
files.set('manifest.json', `${JSON.stringify({ schemaVersion: '1.0.0', project: PROJECT, fixtures: manifest }, null, 2)}\n`);

if (process.argv.includes('--write')) {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  for (const [name, text] of files) writeFileSync(new URL(name, DIR), text);
} else {
  for (const [name, text] of files) if (!existsSync(new URL(name, DIR)) || readFileSync(new URL(name, DIR), 'utf8') !== text) complain(`${name} is missing or differs. Run npm run generate.`);
  for (const name of readdirSync(DIR)) if (!files.has(name)) complain(`${name} is not a known fixture`);
}
console.log(`${fixtures.length} contract fixtures, manifest ${sha256(files.get('manifest.json') ?? '')}`);
if (failed) process.exit(1);
