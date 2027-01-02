/** Live results: signed, complete, independent of their order, and never better than the evidence. All records here are synthetic. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { syntheticKey } from '../../../security/testing.ts';
import { digestOf, toUtc } from '../contracts.ts';
import { INTERFACE_VERSION } from '../index.ts';
import { checklist, matrix, publishedReport, render, RESULTS, TRUST } from './docs.ts';
import { EXTRACT, type Extract } from './openapi.ts';
import { currentCatalogue, ledgerDigest, migrate, project, publicKeyText, QualificationError, recordDigest, signRecord, stateText, type ApprovalRecord, type Caller, type CatalogueEntry, type QualificationRecord, type ReceiptRecord, type SignedRecord, type State, type Trust, type ValidationRecord, type WithdrawalRecord } from './qualification.ts';

const T0 = Date.UTC(2027, 0, 10, 9), MIN = 60_000, DAY = 86_400_000;
const at = (minutes: number): string => toUtc(T0 + minutes * MIN);
const PAGE = 'https://github.com/AxalNetwork/model/', REF = `${PAGE}issues/63#issuecomment-1`;
const PEOPLE = { owner: 'owner', op1: 'operator', op2: 'operator', val1: 'validator', val2: 'validator', self: 'validator' } as const;
type Who = keyof typeof PEOPLE;
/** `self` is a second key of the first operator, with another role. */
const keyRow = (who: Who, change: object = {}) => ({ keyId: `${who}-key`, holder: who === 'self' ? 'op1' : who, role: PEOPLE[who], publicKey: publicKeyText(syntheticKey(`qualification-${who}`)), validFrom: toUtc(T0 - DAY), validUntil: toUtc(T0 + 30 * DAY), revoked: false, ...change });
const trust = (change: Partial<Record<Who, object>> = {}): Trust => ({ schemaVersion: '1.0.0', references: PAGE, maxAgeDays: 180, keys: (Object.keys(PEOPLE) as Who[]).map((w) => keyRow(w, change[w])) });
const by = <R extends QualificationRecord>(who: Who, record: Omit<R, 'signedBy'>, mode: 'fixture' | 'live' = 'fixture'): SignedRecord<R> => signRecord({ ...record, signedBy: `${who}-key` } as R, syntheticKey(`qualification-${who}`), mode);

const catalogue = currentCatalogue(), entry = (id: string): CatalogueEntry => catalogue.find((c) => c.operation === id)!;
const CLIENT = entry('workers.list'), HOST = catalogue.find((c) => c.host)!;
const SCOPE = digestOf('synthetic test account');
const approve = (change: Partial<ApprovalRecord> = {}, who: Who = 'owner') => by<ApprovalRecord>(who, { kind: 'approval', at: at(0), operations: [CLIENT, HOST].map(({ operation, operationDigest }) => ({ operation, operationDigest })), scopeDigest: SCOPE, operator: 'op1', notBefore: at(0), notAfter: at(600), maxRequests: 100, reference: REF, ...change });
const approval = approve();
let evidence = 0;
const receive = (minute: number, outcome: ReceiptRecord['outcome'], change: Partial<ReceiptRecord> = {}, c = CLIENT, who: Who = 'op1') => by<ReceiptRecord>(who, {
  kind: 'receipt', at: at(minute), approval: recordDigest(approval.record), operation: c.operation, operationDigest: c.operationDigest, interfaceVersion: INTERFACE_VERSION, toolPin: c.toolPin, connectorCommit: 'a'.repeat(40),
  caller: c.host ? 'host' : 'code', scopeDigest: SCOPE, outcome, requests: outcome === 'denied' ? 0 : 1, evidenceDigest: digestOf(`evidence ${evidence += 1}`), reference: REF, ...change,
});
const check = (r: SignedRecord<ReceiptRecord>, verdict: 'accepted' | 'rejected' = 'accepted', who: Who = 'val1', change: Partial<ValidationRecord> = {}) => by<ValidationRecord>(who, { kind: 'validation', at: at(700), receipt: recordDigest(r.record), evidenceDigest: r.record.evidenceDigest, verdict, ...change });
const withdraw = (r: SignedRecord<ReceiptRecord>, who: Who = 'owner', change: Partial<WithdrawalRecord> = {}) => by<WithdrawalRecord>(who, { kind: 'withdrawal', at: at(800), receipt: recordDigest(r.record), reason: 'evidence-wrong', ...change });
const END = at(1000);
const ledger = (records: SignedRecord[], asOf: string | null = END) => ({ schemaVersion: '3.0.0' as const, asOf, records });
const run = (records: SignedRecord[], o: { trust?: Trust; asOf?: string; mode?: 'fixture' | 'live'; catalogue?: CatalogueEntry[]; nowMs?: number } = {}) => project(ledger(records, o.asOf), o.trust ?? trust(), { mode: o.mode ?? 'fixture', catalogue: o.catalogue ?? catalogue, ...(o.nowMs === undefined ? {} : { nowMs: o.nowMs }) });
const rowOf = (records: SignedRecord[], c = CLIENT, o: Parameters<typeof run>[1] = {}) => run(records, o).rows.find((r) => r.operation === c.operation)!;
const issuesOf = (f: () => unknown): readonly string[] => { try { f(); } catch (e) { assert.ok(e instanceof QualificationError, String(e)); return e.issues; } return []; };
const codes = (records: SignedRecord[], o: Parameters<typeof run>[1] = {}) => [...new Set(issuesOf(() => run(records, o)).map((i) => i.split(':')[0]))];
function* permutations<T>(list: T[]): Generator<T[]> { if (list.length < 2) { yield list; return; } for (let i = 0; i < list.length; i += 1) for (const rest of permutations([...list.slice(0, i), ...list.slice(i + 1)])) yield [list[i]!, ...rest]; }

test('the published ledger is empty, and all pages say 0 of 56', () => {
  const report = publishedReport();
  assert.deepEqual([report.asOf, report.observations, report.counts], [null, 0, { all: { total: 56, qualified: 0, failed: 0, open: 56 }, client: { total: 41, qualified: 0, failed: 0, open: 41 }, host: { total: 15, qualified: 0, failed: 0, open: 15 } }]);
  assert.ok(report.rows.every((r) => r.state === 'none' && r.reference === null && !r.denied.length));
  // Nobody is trusted yet. The owner adds the first key, and no key of a test may ever be there.
  assert.deepEqual((JSON.parse(readFileSync(TRUST, 'utf8')) as Trust).keys, []);
  assert.deepEqual(migrate({ schemaVersion: '2.0.0', results: [] }), JSON.parse(readFileSync(RESULTS, 'utf8')));
  for (const old of [null, 'x', { schemaVersion: '2.0.0', results: [{ operation: 'workers.list', outcome: 'passed' }] }, { schemaVersion: '3.0.0', results: [] }, { schemaVersion: '2.0.0' }, { schemaVersion: '2.0.0', results: [], more: 1 }]) assert.match(String(issuesOf(() => migrate(old))), /MIGRATION_REFUSED/);
});

type Case = [what: string, records: SignedRecord[], state: State, trust?: Trust];
const cases = (): Case[] => {
  const pass = (m: number, change: Partial<ReceiptRecord> = {}) => receive(m, 'passed', change), fail = (m: number) => receive(m, 'failed');
  const [a, b, c, f, g] = [pass(10), pass(30), pass(50), fail(20), fail(60)];
  const tie = [pass(20), fail(20)] as const, stale = pass(40, { interfaceVersion: '2.0.0' });
  return [
    ['one validated pass', [a, check(a)], 'qualified'],
    ['a pass that nobody checked', [a], 'unvalidated'],
    ['a failure needs no second person', [f], 'failed'],
    ['a later failure', [a, check(a), f], 'failed'],
    ['a later pass after a failure', [f, b, check(b)], 'qualified'],
    ['a later pass after a failure, not checked', [a, check(a), f, b], 'failed'],
    ['pass, failure, pass, failure', [f, b, check(b), g], 'failed'],
    ['a pass and a failure at the same time', [tie[0], check(tie[0]), tie[1]], 'conflict'],
    ['a tie, then a new pass', [tie[0], check(tie[0]), tie[1], b, check(b)], 'qualified'],
    ['a rejected pass', [a, check(a, 'rejected')], 'rejected'],
    ['two validators who disagree', [a, check(a), check(a, 'rejected', 'val2')], 'rejected'],
    ['one validator with two answers', [a, check(a, 'accepted', 'val1', { at: at(701) }), check(a, 'rejected')], 'rejected'],
    ['two validators who agree', [a, check(a), check(a, 'accepted', 'val2')], 'qualified'],
    ['a rejected pass does not bring back an older one', [a, check(a), b, check(b, 'rejected')], 'rejected'],
    ['a withdrawn pass does not bring back an older one', [a, check(a), b, check(b), withdraw(b)], 'withdrawn'],
    ['an older pass that was withdrawn does not touch a newer one', [a, check(a), withdraw(a), b, check(b)], 'qualified'],
    ['a failure cannot be withdrawn', [a, check(a), f, withdraw(f)], 'failed'],
    ['the operator withdraws their own result', [a, check(a), withdraw(a, 'op1')], 'withdrawn'],
    ['another version', [stale, check(stale)], 'outdated'],
    ['a newer record of another version does not replace a current one', [a, check(a), stale, check(stale)], 'qualified'],
    ['two validated passes at the same time', [c, check(c), ...(() => { const d = pass(50, { connectorCommit: 'd'.repeat(40) }); return [d, check(d)]; })()], 'qualified'],
    ['the key of the validator was revoked', [a, check(a)], 'unvalidated', trust({ val1: { revoked: true } })],
    ['the key of the operator was revoked', [a, check(a)], 'withdrawn', trust({ op1: { revoked: true } })],
    ['the key of the owner was revoked', [a, check(a)], 'withdrawn', trust({ owner: { revoked: true } })],
    ['a revoked key cannot hide a failure', [a, check(a), f], 'failed', trust({ op1: { revoked: true } })],
  ];
};

test('each history has one state in every order, also with every record twice', () => {
  for (const [what, some, state, t] of cases()) {
    const records = [approval, ...some], o = t ? { trust: t } : {};
    const want = run(records, o);
    assert.equal(want.rows.find((r) => r.operation === CLIENT.operation)?.state, state, what);
    assert.deepEqual([want.counts.all.qualified, want.counts.client.qualified, want.counts.host.qualified], state === 'qualified' ? [1, 1, 0] : [0, 0, 0], what);
    for (const order of permutations(records.slice(0, 5))) assert.deepEqual(run([...order, ...records.slice(5)], o), want, what);
    for (let i = 1; i < records.length; i += 1) assert.deepEqual(run([...records.slice(i), ...records.slice(0, i)], o), want, what);
    assert.deepEqual(run([...records, ...records].reverse(), o), want, `${what}, twice`);
    if (t) assert.deepEqual(run(records, { trust: { ...t, keys: [...t.keys].reverse() } }), want, 'the order of the keys');
  }
});

test('an input with several faults gives the same list of faults in every order', () => {
  const a = receive(10, 'passed'), x = receive(11, 'passed', { evidenceDigest: a.record.evidenceDigest }), y = receive(12, 'passed', { requests: 0 }), z = check(receive(13, 'passed'));
  const records = [approval, a, x, y, z], want = issuesOf(() => run(records));
  assert.deepEqual(want.map((i) => i.split(':')[0]), ['EVIDENCE_REUSED', 'RECEIPT_MISSING', 'REQUESTS_WRONG']);
  for (const order of permutations(records)) assert.deepEqual(issuesOf(() => run(order)), want);
});

test('a record that is not in order stops the report', () => {
  const ok = receive(10, 'passed'), other = digestOf('other');
  const late = (r: ReceiptRecord) => ({ record: { ...r, connectorCommit: 'b'.repeat(40) }, signature: ok.signature });
  const table: [string, SignedRecord[], string][] = [
    ['the commit was changed after signing', [late(ok.record)], 'SIGNATURE_INVALID'],
    ['signed by nobody known', [{ ...ok, record: { ...ok.record, signedBy: 'stranger' } }], 'SIGNER_UNKNOWN'],
    ['signed with the key of another', [signRecord({ ...ok.record, signedBy: 'op2-key' }, syntheticKey('qualification-op1'), 'fixture')], 'SIGNATURE_INVALID'],
    ['signed for the published ledger', [signRecord(ok.record, syntheticKey('qualification-op1'), 'live')], 'SIGNATURE_INVALID'],
    ['an operator who approves', [approve({ operator: 'op1', at: toUtc(T0 - MIN) }, 'op1')], 'SIGNER_NOT_ALLOWED'],
    ['a validator who measures', [receive(10, 'passed', {}, CLIENT, 'val1')], 'SIGNER_NOT_ALLOWED,APPROVAL_SCOPE'],
    ['an operator who validates', [ok, check(ok, 'accepted', 'op2')], 'SIGNER_NOT_ALLOWED'],
    ['the operator with a second key', [ok, check(ok, 'accepted', 'self')], 'NOT_INDEPENDENT'],
    ['an operator whom nobody approved', [receive(10, 'passed', {}, CLIENT, 'op2')], 'APPROVAL_SCOPE'],
    ['another account', [receive(10, 'passed', { scopeDigest: other })], 'APPROVAL_SCOPE'],
    ['an operation that was not approved', [receive(10, 'passed', {}, entry('kv.list'))], 'APPROVAL_SCOPE'],
    ['another definition than the approved one', [receive(10, 'passed', { operationDigest: other })], 'APPROVAL_SCOPE'],
    ['no such approval', [receive(10, 'passed', { approval: other })], 'APPROVAL_MISSING'],
    ['before the approved time', [approve({ notBefore: at(20) }), receive(10, 'passed', { approval: recordDigest(approve({ notBefore: at(20) }).record) })], 'APPROVAL_TIME'],
    ['at the end of the approved time', [receive(600, 'passed')], 'APPROVAL_TIME'],
    ['more requests than approved', [receive(10, 'passed', { requests: 60 }), receive(11, 'failed', { requests: 41 })], 'APPROVAL_REQUESTS'],
    ['an approval after the fact', [approve({ at: at(1) })], 'APPROVAL_WINDOW'],
    ['an approval for two days', [approve({ notAfter: at(2 * 24 * 60) })], 'APPROVAL_WINDOW'],
    ['an approval that ends before it starts', [approve({ notAfter: at(0) })], 'APPROVAL_WINDOW'],
    ['an approval for somebody unknown', [approve({ operator: 'nobody' })], 'OPERATOR_UNKNOWN'],
    ['an approval of an unknown operation', [approve({ operations: [{ operation: 'workers.write', operationDigest: other }] })], 'OPERATION_UNKNOWN'],
    ['an approval that names one operation twice', [approve({ operations: [{ operation: 'kv.list', operationDigest: other }, { operation: 'kv.list', operationDigest: SCOPE }] })], 'OPERATION_TWICE'],
    ['an unknown operation', [receive(10, 'passed', { operation: 'workers.write' })], 'OPERATION_UNKNOWN'],
    ['from the future', [receive(1001, 'failed')], 'TIME_IN_FUTURE,APPROVAL_TIME'],
    ['a key before its time', [approve({ at: toUtc(T0 - 2 * DAY) })], 'SIGNER_OUT_OF_TIME'],
    ['a check before the read', [ok, check(ok, 'accepted', 'val1', { at: at(9) })], 'BEFORE_RECEIPT'],
    ['a withdrawal before the read', [ok, withdraw(ok, 'owner', { at: at(9) })], 'BEFORE_RECEIPT'],
    ['a check of other evidence', [ok, check(ok, 'accepted', 'val1', { evidenceDigest: other })], 'EVIDENCE_DIFFERS'],
    ['a check of nothing', [check(ok)], 'RECEIPT_MISSING'],
    ['a withdrawal of nothing', [withdraw(ok)], 'RECEIPT_MISSING'],
    ['one piece of evidence for two reads', [ok, receive(11, 'passed', { evidenceDigest: ok.record.evidenceDigest })], 'EVIDENCE_REUSED'],
    ['a pass without a request', [receive(10, 'passed', { requests: 0 })], 'REQUESTS_WRONG'],
    ['a host-only operation that a client read', [receive(10, 'passed', { caller: 'codex' }, HOST)], 'CALLER_WRONG'],
    ['a client operation that was denied', [receive(10, 'denied')], 'CALLER_WRONG'],
    ['a host that was denied', [receive(10, 'denied', {}, HOST)], 'CALLER_WRONG'],
    ['a denial that sent something', [receive(10, 'denied', { caller: 'codex', requests: 1 }, HOST)], 'REQUESTS_WRONG'],
    ['a client operation without its pin', [receive(10, 'passed', { toolPin: null })], 'TOOL_PIN_WRONG'],
    ['a host-only operation with a pin', [receive(10, 'passed', { toolPin: other }, HOST)], 'TOOL_PIN_WRONG'],
  ];
  for (const [what, records, want] of table) assert.deepEqual(codes([approval, ...records]).sort(), want.split(',').sort(), what);
  for (const [change, want] of [[{ at: '2027-01-10' }, 'RECORD_INVALID'], [{ at: '2027-02-30T09:00:00.000Z' }, 'RECORD_INVALID'], [{ connectorCommit: 'main' }, 'RECORD_INVALID'], [{ caller: 'gpt' }, 'RECORD_INVALID'], [{ reviewed: true }, 'RECORD_INVALID'], [{ requests: 0.5 }, 'RECORD_INVALID'], [{ evidenceDigest: undefined }, 'RECORD_INVALID']] as const) {
    const record = JSON.parse(JSON.stringify({ ...ok.record, ...change })) as ReceiptRecord;
    assert.deepEqual(codes([approval, signRecord(record, syntheticKey('qualification-op1'), 'fixture')]), [want], JSON.stringify(change));
  }
});

test('private links, identifiers and texts cannot get into a record, an error or a page', () => {
  const secret = 'https://drive.example/private?token=abc|<script>';
  for (const reference of [secret, 'https://github.com/AxalNetwork/model', `${PAGE}blob/main/x`, `${PAGE}issues/63?x=1`, `${PAGE}issues/63/../../x`, 'https://github.com/AxalNetwork/StudioOS/issues/1', 'https://github.com/AxalNetwork/model/issues/63#issuecomment-1\n', 'javascript:alert(1)']) assert.match(codes([approval, receive(10, 'passed', { reference })]).join(), /^(?:REFERENCE_NOT_PUBLIC|RECORD_INVALID)$/, reference);
  for (const change of [{ response: 'body' }, { operation: secret }, { connectorCommit: secret }]) {
    const issues = issuesOf(() => run([approval, receive(10, 'passed', change as never)]));
    assert.ok(issues.length && !issues.join().includes('drive') && !issues.join().includes('body'), issues.join());
  }
  assert.deepEqual(issuesOf(() => project({ ...ledger([]), note: secret }, trust(), { mode: 'fixture' })), ['LEDGER_INVALID: the ledger does not have the expected form']);
});

test('a ledger or a trust file that is not whole is refused', () => {
  const a = receive(10, 'passed');
  for (const bad of [null, [], {}, ledger([], 'today'), ledger([approval], null), { schemaVersion: '2.0.0', results: [] }, { ...ledger([]), records: [{ record: { kind: 'note' }, signature: 'x' }] }, ledger([{ ...a, signature: '' }])]) assert.match(issuesOf(() => project(bad, trust(), { mode: 'fixture' })).join(), /^LEDGER_INVALID/);
  assert.match(issuesOf(() => run([approval], { nowMs: T0 })).join(), /asOf is in the future/);
  assert.equal(run([approval], { nowMs: T0 + 1000 * MIN }).asOf, END);
  const rsa = 'A'.repeat(60);
  for (const [t, code] of [
    [{ ...trust(), keys: [keyRow('owner'), keyRow('owner')] }, 'TRUST_AMBIGUOUS'],
    [trust({ self: { holder: 'val3', publicKey: keyRow('op1').publicKey } }), 'TRUST_AMBIGUOUS'],
    [trust({ owner: { publicKey: rsa } }), 'TRUST_INVALID'], [trust({ owner: { role: 'admin' } }), 'TRUST_INVALID'], [trust({ owner: { validUntil: toUtc(T0 - 2 * DAY) } }), 'TRUST_INVALID'],
    [{ ...trust(), references: 'https://example.com/' }, 'TRUST_INVALID'], [{ ...trust(), maxAgeDays: 0 }, 'TRUST_INVALID'], [null, 'TRUST_INVALID'],
  ] as const) assert.match(issuesOf(() => project(ledger([]), t, { mode: 'fixture' })).join(), new RegExp(`^${code}`));
});

test('the published ledger does not take a record that was signed for a test', () => {
  const a = receive(10, 'passed'), records = [approval, a, check(a)];
  assert.equal(run(records).counts.all.qualified, 1);
  assert.deepEqual(codes(records, { mode: 'live' }), ['SIGNATURE_INVALID']);
  assert.throws(() => project(ledger(records), JSON.parse(readFileSync(TRUST, 'utf8')), { mode: 'live' }), /SIGNER_UNKNOWN/);
});

test('a pass ends with its age, its operation, its pin and its version', () => {
  const a = receive(10, 'passed'), records = [approval, a, check(a)];
  const day = (n: number) => toUtc(T0 + 10 * MIN + n * DAY);
  assert.deepEqual([rowOf(records, CLIENT, { asOf: day(180) }).state, rowOf(records, CLIENT, { asOf: toUtc(T0 + 10 * MIN + 180 * DAY + 1) }).state], ['qualified', 'expired']);
  // The catalogue of a later version: the old record stays readable and counts no more, a failure included.
  for (const change of [{ operationDigest: digestOf('new') }, { toolPin: digestOf('new') }]) {
    const next = catalogue.map((c) => (c === CLIENT ? { ...c, ...change } : c));
    assert.equal(rowOf(records, CLIENT, { catalogue: next }).state, 'outdated');
    assert.equal(run(records, { catalogue: next }).counts.all.qualified, 0);
  }
  assert.deepEqual(codes(records, { catalogue: catalogue.filter((c) => c !== CLIENT) }), ['OPERATION_UNKNOWN']);
});

test('each client is counted by itself, and a pass through one does not outweigh a failure through another', () => {
  const via = (caller: Caller, m: number, outcome: 'passed' | 'failed') => receive(m, outcome, { caller });
  const code = via('code', 10, 'passed'), codex = via('codex', 20, 'passed'), broken = via('claude-code', 15, 'failed');
  const both = rowOf([approval, code, check(code), codex, check(codex)]);
  assert.deepEqual([both.state, both.callers, both.observedAt], ['qualified', { code: 'qualified', codex: 'qualified' }, at(20)]);
  const mixed = rowOf([approval, code, check(code), codex, check(codex), broken]);
  assert.deepEqual([mixed.state, mixed.callers], ['failed', { code: 'qualified', 'claude-code': 'failed', codex: 'qualified' }]);
});

test('a refused client is recorded for a host-only operation, and never qualifies it', () => {
  const no = receive(10, 'denied', { caller: 'codex' }, HOST), yes = receive(20, 'passed', {}, HOST), hole = receive(30, 'failed', { caller: 'codex' }, HOST);
  assert.deepEqual([rowOf([approval, no], HOST).denied, rowOf([approval, no, check(no)], HOST).denied, rowOf([approval, no, check(no)], HOST).state], [[], ['codex'], 'none']);
  const r = run([approval, no, check(no), yes, check(yes)]);
  assert.deepEqual([r.counts.host.qualified, r.counts.client.qualified], [1, 0]);
  assert.equal(rowOf([approval, yes, check(yes), hole], HOST).state, 'failed', 'a client that got through is a failure of the operation');
});

test('every operation can be qualified, and the three pages agree in each state', () => {
  const all = approve({ operations: catalogue.map(({ operation, operationDigest }) => ({ operation, operationDigest })) });
  const extract = JSON.parse(readFileSync(EXTRACT, 'utf8')) as Extract;
  const rows = catalogue.map((c, i) => receive(1 + i, i % 5 === 0 ? 'failed' : 'passed', { approval: recordDigest(all.record) }, c));
  const checked = rows.filter((r, i) => r.record.outcome === 'passed' && i % 5 !== 1).map((r) => check(r));
  for (const records of [[all, ...rows, ...rows.filter((r) => r.record.outcome === 'passed').map((r) => check(r))], [all, ...rows, ...checked]]) {
    const report = run(records), { qualified, failed, open } = report.counts.all;
    assert.equal(qualified, records.filter((r) => r.record.kind === 'validation').length);
    const pages = [render(extract, report), checklist(report), matrix(report)];
    for (const page of pages) { assert.ok(page.includes(`${qualified} of 56 operations are live-qualified.`)); assert.ok(!page.includes('No operation has been run')); }
    assert.ok(pages[2]!.includes(`**${qualified} passed, ${failed} failed, ${open} not qualified.**`));
    for (const r of report.rows) {
      assert.ok(pages[1]!.includes(`## ${r.operation}\n\nState: ${stateText(r)}.`), r.operation);
      assert.ok(pages[2]!.includes(`| [${r.operation}](checklist.md#${r.operation.replaceAll('.', '')}) | ${stateText(r)} |`), r.operation);
    }
  }
});

test('current time and a newer unchecked observation prevent reuse of an old pass', () => {
  const a = receive(10, 'passed'), b = receive(30, 'passed');
  const records = [approval, a, check(a), b];
  for (const order of permutations(records)) assert.equal(rowOf(order).state, 'unvalidated');
  const nowMs = T0 + 181 * DAY;
  assert.equal(rowOf([approval, a, check(a)], CLIENT, { nowMs }).state, 'expired');
});

test('live status requires a reviewed whole snapshot for one connector revision', () => {
  const a = receive(10, 'passed'), b = receive(20, 'failed', { connectorCommit: 'b'.repeat(40) });
  const live = (r: SignedRecord): SignedRecord => signRecord(r.record, syntheticKey(`qualification-${r.record.signedBy.replace(/-key$/, '')}`), 'live');
  const records = [approval, a, check(a), b].map(live);
  const t = { ...trust(), live: { connectorCommit: a.record.connectorCommit, ledgerDigest: ledgerDigest(ledger(records)) } };
  const opts = { mode: 'live' as const, nowMs: T0 + 1000 * MIN };
  assert.deepEqual(run(records, { ...opts, trust: t }), run([...records, records[0]!].reverse(), { ...opts, trust: t }));
  assert.equal(rowOf(records, CLIENT, { ...opts, trust: t }).state, 'qualified');
  assert.equal(rowOf(records, CLIENT, { ...opts, trust: { ...t, live: { ...t.live, connectorCommit: b.record.connectorCommit } } }).state, 'failed');
  assert.deepEqual(codes(records, opts), ['LIVE_SNAPSHOT_UNAPPROVED']);
  assert.deepEqual(codes(records.slice(0, -1), { ...opts, trust: t }), ['LIVE_SNAPSHOT_CHANGED']);
  assert.deepEqual(issuesOf(() => project(ledger([], null), t, opts)), ['LIVE_SNAPSHOT_CHANGED: the complete ledger does not match the reviewed pin']);
});
