import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deriveId, digestOf, linkTo, ManualClock, openDatabase } from '#shared';
import { sourceRef } from '#test-support/records';
import { appendRevocation, sha256, type ExportIndex, type LedgerEntry, type RightsDecision } from '../../intake/index.ts';
import { allowRag, config, keyOf, PURPOSE, ROOT, tabsOf, url, type Row } from '../../intake/test/synthetic.ts';
import { modeOf, privateFolder, underLaxUmask } from '../../intake/test/private-folder.ts';
import { ExperienceStore, sealLesson, type LessonDraft } from '../../memory/index.ts';
import { admit, code, find, guard, lesson, trust } from '../../memory/test/support.ts';
import { ask, EvidenceStore } from '../index.ts';

/**
 * The whole import, rehearsed with the real command, real files on disk and a new start of every part after each step. All of it is
 * invented: six fields of venture work, a copy, a file that somebody denied, one whose permission ran out and one with no evidence row.
 */
type File = { n: number; field: string; text: string; revision?: string };
const FIELDS: (File & { q: string; a: RegExp })[] = [
  { n: 1, field: 'venture formation', text: '# Gates for new ventures\n\nThe problem gate needs 24 recorded interviews with buyers.\n', q: 'How many recorded interviews does the problem gate need?', a: /24 recorded/ },
  { n: 2, field: 'funding', text: '# Terms of Fund Alder\n\nThe management fee of Fund Alder is 2.1% of commitments a year.\n', q: 'What is the management fee of Fund Alder?', a: /2\.1%/ },
  { n: 3, field: 'investor research', text: '# Investor notes\n\nMerrow Pension wants audited accounts before it signs a commitment.\n', q: 'What does Merrow Pension want before it signs a commitment?', a: /audited accounts/ },
  { n: 4, field: 'startup operations', text: '# Expenses\n\nA hotel night on a business trip is paid up to 165 euros.\n', q: 'Up to how many euros is a hotel night on a business trip paid?', a: /165 euros/ },
  { n: 5, field: 'financial research', text: '# Burn of Orvane\n\nThe average monthly burn of Orvane was 210,000 euros in the third quarter.\n', q: 'What was the average monthly burn of Orvane?', a: /210,000/ },
  { n: 6, field: 'AI-native workflows', text: '# Agents in support\n\nA support agent may send a refund of at most 40 euros without a person.\n', q: 'How large a refund may a support agent send without a person?', a: /40 euros/ },
];
const NOTE: File = { n: 12, field: 'a note', text: '# Offsite\n\nThe offsite is in the first week of June.\n' }, COPY: File = { n: 7, field: 'a copy of the note', text: NOTE.text }, DENIED: File = { n: 8, field: 'denied', text: '# Board\n\nThe secret board seat goes to Quendrith Vale.\n' }, LAPSED: File = { n: 9, field: 'lapsed', text: '# Salaries\n\nThe chief of Orvane earns 88,000 euros a year.\n' }, LOOSE: File = { n: 10, field: 'no evidence row', text: '# Loose\n\nThe loose memo names 31 firms.\n' };
const FILES: File[] = [...FIELDS, NOTE, COPY, DENIED, LAPSED, LOOSE], NOW = '2026-01-20T00:00:00Z';
const rights = (n: number, revision = 'r1', over: Partial<RightsDecision> = {}) => allowRag(n).map((d) => ({ ...d, id: `${d.id}-${revision}`, revision, ...over }));
const DECISIONS = [...[1, 2, 3, 4, 5, 6, 7, 10, 12].flatMap((n) => rights(n)), ...rights(8, 'r1', { verdict: 'deny' }), ...rights(9, 'r1', { expiresAt: '2026-01-14T00:00:00Z' })];

function office() {
  const home = mkdtempSync(join(tmpdir(), 'rehearsal-')), out = privateFolder(home, 'private'), db = join(out, 'evidence.db'), state = { ledger: [] as LedgerEntry[] };
  const sync = (files: File[], decisions: RightsDecision[], asOf: string, rows: Row[] = files.map((f): Row => [`A-${f.n}`, f.n, f.revision ?? 'r1']), refused = false) => {
    const dir = mkdtempSync(join(home, 'export-')); mkdirSync(join(dir, 'files'));
    for (const f of files) writeFileSync(join(dir, 'files', `${f.n}.md`), f.text);
    const index: ExportIndex = { schemaVersion: 'intake-export/1', capturedAt: '2026-01-14T00:00:00Z', files: files.map((f) => ({ file: `files/${f.n}.md`, locator: url(f.n), revision: f.revision ?? 'r1', mimeType: 'text/markdown', parents: [ROOT], isShortcut: false, trashed: false })) };
    writeFileSync(join(dir, 'export.json'), JSON.stringify(index));
    writeFileSync(join(home, 'register.json'), JSON.stringify({ tabs: tabsOf(rows, rows.filter((r) => r[1] !== LOOSE.n && r[3] !== 'superseded')) }));
    writeFileSync(join(home, 'config.json'), JSON.stringify(config({ asOf, decisions, revocations: state.ledger })));
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../sync-cli.ts', import.meta.url)), '--db', db, '--register', join(home, 'register.json'), '--config', join(home, 'config.json'), '--scope', 'research', '--now', NOW, '--export', dir], { encoding: 'utf8' });
    if (refused) return r.stderr;
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!/SYNTHETIC|google|src_|Orvane|Merrow|Quendrith|Alder|euros|\.md/.test(r.stdout + r.stderr), 'counts and reasons only');
    return JSON.parse(r.stdout);
  };
  /** Opens the index anew, as after a restart, and asks. */
  const answer = async (q: string, scope = 'research') => {
    const store = new EvidenceStore(db);
    try { return await ask(q, { store, reader: { principal: 'p', purpose: PURPOSE, scopes: [scope], lanes: ['research'] }, now: () => NOW, ledger: () => state.ledger }); } finally { store.close(); }
  };
  const held = () => { const s = new EvidenceStore(db, { readOnly: true }); try { return s.holding('research'); } finally { s.close(); } };
  return { home, out, db, state, sync, answer, held };
}

test('a small import from register to answers: what is ready, what is held and why, in six fields', () => underLaxUmask(async () => {
  const o = office(), r = o.sync(FILES, DECISIONS, '2026-01-15T00:00:00Z');
  assert.deepEqual(r.readiness, { sources: 11, currentRevision: 8, ready: 8, reviewed: 8, endingSoon: 0, copies: 1, owner: 'not_in_register', notReady: { rights_denied: 1, rights_expired: 1, unmatched: 1 } });
  assert.equal(r.sync.added, 8);
  for (const f of FIELDS) {
    const a = await o.answer(f.q); assert.equal(a.status, 'answered', f.field);
    const c = a.claims[0]!.citations[0]!; assert.deepEqual([c.sourceId, c.revision], [keyOf(f.n), 'r1'], f.field); assert.match(c.quote, f.a);
  }
  for (const q of ['Who gets the secret board seat?', 'What does the chief of Orvane earn a year?', 'How many firms does the loose memo name?']) { const a = await o.answer(q); assert.equal(a.status, 'abstained', q); assert.ok(!/Quendrith|88,000|31 firms/.test(JSON.stringify(a))); }
  // Another project gets the same refusal whether or not something is there.
  const [there, nowhere] = [await o.answer(FIELDS[4]!.q, 'other'), await office2().answer(FIELDS[4]!.q, 'other')];
  assert.deepEqual(there, nowhere); assert.deepEqual([there.status, there.leads, there.claims], ['abstained', [], []]);
  for (const f of readdirSync(o.out)) { const b = readFileSync(join(o.out, f)); for (const secret of ['Quendrith', '88,000', '31 firms']) assert.ok(!b.includes(secret), `${f} holds text that nobody approved`); }
  // Everything stays with its owner, although this machine would let the group write.
  assert.deepEqual([modeOf(o.out), ...readdirSync(o.out).map((f) => modeOf(join(o.out, f)))], [0o700, ...readdirSync(o.out).map(() => 0o600)]);
}));
/** An office whose index is empty. */
function office2() { const o = office(); new EvidenceStore(o.db).close(); return o; }

test('a new revision, a successor and a withdrawal reach answers, cached answers and memory, also after a restart', () => underLaxUmask(async () => {
  const o = office(), burn = FIELDS[4]!, hotel = FIELDS[3]!; o.sync(FILES, DECISIONS, '2026-01-15T00:00:00Z');
  // A lesson that rests on the burn note, kept in a database of its own.
  const plain = lesson(), { id: _i, digest: _d, format: _f, ...draft } = plain.lesson, key = keyOf(burn.n);
  const source = sourceRef({ id: deriveId('src', 'burn'), sourceType: 'drive_revision', locator: `${key} line 3`, path: null, startLine: null, endLine: null, sensitivity: 'internal', contentDigest: digestOf('text') });
  const x = { records: [source, ...plain.records.slice(1)], lesson: sealLesson({ ...(draft as LessonDraft), evidence: [linkTo('supports', source), ...plain.lesson.evidence.slice(1)], sourceKeys: [{ source: source.id, key, file: sha256(Buffer.from(burn.text)) as never }] }) };
  const path = join(o.out, 'memory.db'), clock = new ManualClock('2026-12-24T15:00:00.000Z');
  const memory = <T>(f: (s: ExperienceStore) => T): T => { const db = openDatabase(path, { clock }); try { return f(new ExperienceStore(db, { clock, trust: trust(), guard: guard() })); } finally { db.close(); } };
  memory((s) => admit(s, x));
  const recall = () => { const now = new Map(o.held().map((h) => [h.sourceId, h.digest])); return memory((s) => find(s, { ...code(), document: (k) => now.get(k) ?? null }, o.state.ledger)); };
  assert.deepEqual(recall(), [x.lesson.id]);
  for (const f of [burn, hotel]) for (let i = 0; i < 2; i++) assert.match((await o.answer(f.q)).answer, f.a);

  // The burn note gets a new revision. The expense rules get a successor in another file, and the register says so.
  const edited = FILES.map((f) => (f.n === burn.n ? { ...f, text: burn.text.replace('210,000', '265,000'), revision: 'r2' } : f)), next: File = { n: 11, field: 'successor of 4', text: hotel.text.replace('165', '180') };
  const rows = [...edited, next].map((f): Row => (f.n === hotel.n ? [`A-${f.n}`, f.n, 'r1', 'superseded', 'A-11'] : [`A-${f.n}`, f.n, f.revision ?? 'r1']));
  const r = o.sync([...edited, next], [...DECISIONS, ...rights(burn.n, 'r2'), ...rights(11)], '2026-01-16T00:00:00Z', rows);
  assert.deepEqual([r.sync.replaced, r.sync.added, r.sync.removed, r.readiness.ready], [1, 1, 1, 8]);
  const now = await o.answer(burn.q); assert.match(now.answer, /265,000/); assert.equal(now.claims[0]!.citations[0]!.revision, 'r2');
  const trip = await o.answer(hotel.q); assert.match(trip.answer, /180 euros/); assert.equal(trip.claims[0]!.citations[0]!.sourceId, keyOf(11));
  assert.ok(!/210,000|165 euros/.test(JSON.stringify([now, trip]))); assert.deepEqual(recall(), [], 'the lesson rested on the old text');

  // The new note is withdrawn. Reads stop before the next import, and the import removes the text.
  o.state.ledger = appendRevocation([], { sourceKey: key, uses: 'all', reason: 'withdrawn', actor: 'owner', at: NOW });
  assert.equal((await o.answer(burn.q)).status, 'abstained');
  const gone = o.sync([...edited, next], [...DECISIONS, ...rights(burn.n, 'r2'), ...rights(11)], '2026-01-17T00:00:00Z', rows);
  assert.deepEqual([gone.sync.withdrawn.remaining, gone.readiness.ready, gone.readiness.notReady.rights_revoked], [0, 7, 1]);
  assert.equal((await o.answer(burn.q)).status, 'abstained'); assert.deepEqual(recall(), []);
  assert.ok(!o.held().some((h) => h.sourceId === key)); assert.ok(!readFileSync(o.db).includes('265,000'));
  // An older list of withdrawals brings nothing back.
  o.state.ledger = []; assert.equal((await o.answer(burn.q)).reason, 'revocation_state_unavailable');
}));

test('an import into a folder that others can write to is refused, and the folder is left as it was', () => {
  const o = office();
  for (const mode of [0o775, 0o770, 0o702]) {
    chmodSync(o.out, mode);
    assert.match(String(o.sync(FILES, DECISIONS, '2026-01-15T00:00:00Z', undefined, true)), /others can write to the private folder/);
    assert.deepEqual([modeOf(o.out), readdirSync(o.out)], [mode, []]);
  }
});
