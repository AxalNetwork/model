/** Withdrawal defects that another session found and reproduced, kept so that they cannot come back. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ask } from '../ask.ts';
import { TrigramEmbedder } from '../embed.ts';
import { EvidenceStore } from '../store.ts';
import { appendRevocation, sha256 } from '../../intake/index.ts';
import { build, corpus, decide, PURPOSE, reader, rights, toSource, withdraw } from './corpus.ts';

const doc = corpus.documents.find((d) => d.id === 'r-queue')!, Q = 'How many times does the relay queue retry a failed delivery?';
const f = (ledger: ReturnType<typeof withdraw>) => ({ reader, now: corpus.now, ledger, commit: corpus.commit });

test('R1 the index refuses a ledger older than one it was already given', () => {
  const { store } = build(':memory:', [doc]), newer = withdraw([], 'src_r-queue');
  store.putDecisions(decide('src_new', 'r1'));
  store.putSource({ ...toSource({ ...doc, id: 'new', text: 'Unrelated text.' }), rightsKey: 'src_new' }, { purpose: PURPOSE, now: corpus.now, ledger: newer });
  const shown = (l: typeof newer) => store.search('relay queue', f(l)).hits.map((h) => h.sourceId).filter((s) => s === 'r-queue').length;
  assert.equal(shown(newer), 0);
  assert.throws(() => assert.equal(shown([]), 0, 'withdrawn text served'), /older than this index/);
});
test('R2 text whose rights have ended does not stay in the file after a purge, or is counted as left', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zz-')), path = join(dir, 'e.db');
  try {
    const store = new EvidenceStore(path), d = { ...doc, text: 'Zanzibar marmalade parks the relay.' };
    store.putDecisions(decide(rights(d), 'r1', '2026-01-15T06:00:00Z'));
    store.putSource(toSource(d), { purpose: PURPOSE, now: '2026-01-15T00:00:00Z', ledger: [] });
    assert.equal(store.search('marmalade', f([])).hits.length, 0);
    const r = store.purge([], corpus.now); store.close();
    assert.ok(r.remaining > 0 || !readFileSync(path).includes('marmalade'), JSON.stringify(r));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('R3 withdrawn text is not handed to an embedder', async () => {
  const { store } = build(':memory:', [doc]), ledger = withdraw([], 'src_r-queue'), e = new TrigramEmbedder(), seen: string[] = [];
  store.putDecisions(decide('src_new', 'r1'));
  store.putSource({ ...toSource({ ...doc, id: 'new', text: 'Unrelated text.' }), rightsKey: 'src_new' }, { purpose: PURPOSE, now: corpus.now, ledger });
  await store.embedAll({ local: true, model: 'm', dims: 512, embed: (t) => { seen.push(...t); return e.embed(t); } }, () => ({ ledger, now: corpus.now }));
  assert.deepEqual(seen, ['Unrelated text.']);
});
test('R4 a withdrawal reaches a copy of the same bytes only if it names them, before and after a purge', () => {
  const copy = { ...doc, id: 'r-copy' }, named = appendRevocation([], { sourceKey: 'src_r-queue', contentDigest: sha256(doc.text), uses: 'all', reason: 'withdrawn', actor: 'owner', at: '2026-01-15T11:59:00Z' });
  for (const [ledger, left] of [[named, []], [withdraw([], 'src_r-queue'), ['r-copy']]] as const) {
    const { store } = build(':memory:', [doc, copy]), shown = () => [...new Set(store.search('relay queue retry', f(ledger)).hits.map((h) => h.sourceId))];
    assert.deepEqual(shown(), left); store.purge(ledger, corpus.now); assert.deepEqual(shown(), left);
  }
});
test('R5 an answer is not cached after another process has purged it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zz-')), path = join(dir, 'e.db');
  try {
    const b = build(path, [doc]), second = new EvidenceStore(path), ledger = withdraw([], 'src_r-queue');
    const real = b.store; let purged = false;
    const store = new Proxy(real, { get: (t, k) => { const v = Reflect.get(t, k, t); if (k === 'cache') return (...a: Parameters<EvidenceStore['cache']>) => { second.purge(ledger, corpus.now); purged = true; return real.cache(...a); }; return typeof v === 'function' ? v.bind(t) : v; } });
    const a = await ask(Q, { ...b.options, store });
    assert.ok(purged);
    real.close(); second.close();
    assert.equal(a.reason, 'revocation_state_unavailable');
    assert.deepEqual([a.claims, a.leads], [[], []]);
    const quote = doc.text.split('\n').find((line) => line.length > 20)!;
    assert.ok(!readFileSync(path).includes(quote), 'the withdrawn text is in the file again');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('text is embedded only while its rights last, and a refused source does not undo the newer ledger', async () => {
  const d = { ...doc, text: 'Zanzibar marmalade parks the relay.' }, { store } = build(':memory:', [d]), seen: string[] = [], e = new TrigramEmbedder();
  const embed = async (t: string[]) => { seen.push(...t); return e.embed(t); };
  assert.equal(await store.embedAll({ local: true, model: 'm', dims: 512, embed }, () => ({ ledger: [], now: '2027-01-01T00:00:00Z' })), 0);
  assert.deepEqual(seen, []);
  const newer = withdraw([], 'src_r-queue');
  assert.throws(() => store.putSource(toSource(d), { purpose: PURPOSE, now: corpus.now, ledger: newer }), /revoked/);
  assert.throws(() => store.search('relay', f([])), /older than this index/);
});
