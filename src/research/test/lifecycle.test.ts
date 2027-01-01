import assert from 'node:assert/strict';
import { cpSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deriveId, digestOf, linkTo, ManualClock } from '#shared';
import { actor, decision, POLICY, PROJECT, receipt, review, SOURCE_SHA, sourceRef, T1 } from '#test-support/records';
import { appendRevocation, chunkBlocks, ledgerHead, parseMarkdown, sha256, type LedgerEntry, type RightsDecision } from '../../intake/index.ts';
import { ADMIT, HoldoutGuard, holdoutFile, lessonSubject, Memory, sealLesson } from '../../memory/index.ts';
import { ask, EvidenceStore, restoreEvidenceBackup, TrigramEmbedder, verifiedWithdrawal, type Filter, type SourceInput } from '../../retrieval/index.ts';
import { withdrawalReceipt } from '../index.ts';

const NOW = '2026-12-24T15:00:00.000Z', UNTIL = '2027-03-01T00:00:00.000Z', PURPOSE = 'synthetic';
const FILE = 'src/relay.ts', MARKER = 'Zanzibarmarmalade', KEY = 'src_relay';
const Q = 'How many times does the relay queue retry a failed delivery?';
const raw = `The relay queue retries a failed delivery at most 5 times. ${MARKER}.`;
const other = 'The harbour ledger has 8 seats per team.';
const grant = (key: string) => (['storage', 'indexing', 'retrieval'] as const).map((use): RightsDecision => ({
  id: `${key}-${use}`, sourceKey: key, revision: 'r1', use, purpose: PURPOSE, verdict: 'allow', preparedBy: 'author',
  reviewer: 'reviewer', evidence: ['synthetic'], decidedAt: T1, expiresAt: UNTIL,
}));
const source = (key: string, text: string): SourceInput => ({
  rightsKey: key, sourceId: key, lane: 'research', scope: 'engineering', revision: 'r1', title: 'Synthetic relay',
  contentDigest: sha256(text), reliability: 70, observedAt: NOW,
  chunks: chunkBlocks(parseMarkdown(text).blocks, { sourceKey: key, revision: 'r1' }),
});
const filter = (ledger: LedgerEntry[]): Filter => ({
  reader: { principal: 'reader', purpose: PURPOSE, scopes: ['engineering'], lanes: ['research'] }, now: NOW, ledger,
});

function addLesson(memory: Memory) {
  const tag = 'lifecycle', testName = 'relay test', repo = 'AxalNetwork/StudioOS';
  const original = sourceRef({ id: deriveId('src', tag), path: FILE, contentDigest: sha256(raw) });
  const result = receipt({ id: deriveId('rcp', tag), status: 'succeeded', inputDigest: digestOf(tag), idempotencyKey: 'fixture:lifecycle:0001' });
  const outcome = review({ id: deriveId('rev', 'outcome', tag), verdict: 'accepted', authorId: 'agent:writer-1',
    checks: [{ name: testName, status: 'passed', receipt: linkTo('receipt', result) }] });
  const lesson = sealLesson({
    project: PROJECT, kind: 'accepted_fix', topic: 'relay/retry-limit', title: 'Relay retries need a ceiling',
    guidance: `The last relay failure is recorded once. ${MARKER}.`, rootCause: 'The retry loop had no upper bound.',
    scope: { repository: repo, paths: [FILE], symbols: [{ path: FILE, name: 'deliver', digest: digestOf('deliver') }] },
    base: SOURCE_SHA, change: 'a'.repeat(40), evidence: [linkTo('supports', original), linkTo('receipt', result), linkTo('supports', outcome)],
    sourceKeys: [{ source: original.id, key: KEY, file: sha256(raw) }], failedAttempts: [], tests: [{ name: testName, receipt: result.id }],
    outcomeReview: outcome.id, confidence: 'medium', applicability: { dependencies: [], decisions: [], bounds: '' },
    restrictions: ['internal engineering only'], supersedes: [], author: 'agent:diagnoser-1', createdAt: T1, expiresAt: UNTIL,
  });
  const experience = memory.experience();
  experience.stage(lesson, [original, result, outcome], []);
  experience.admit(lesson.id, review({ id: deriveId('rev', 'lesson', tag), subject: lessonSubject(lesson), authorId: lesson.author }),
    decision({ id: deriveId('dec', lesson.id), decisionType: 'memory_admission',
      subject: { rel: 'subject', kind: 'Artifact', id: lesson.id, digest: lesson.digest }, actions: [ADMIT],
      requestedBy: lesson.author, createdAt: '2026-12-24T14:00:00.000Z', expiresAt: UNTIL, actor: actor('human', 'approver-1') }), []);
  return (ledger: LedgerEntry[]) => lookupFor(memory, () => ledger);
}

function lookupFor(memory: Memory, ledger: () => LedgerEntry[]) {
  const code = { repository: 'AxalNetwork/StudioOS', commit: SOURCE_SHA, symbolDigest: () => digestOf('deliver'), dependency: () => '', decision: () => '' };
  return memory.lessons().lookup({ paths: [FILE], code, ledger });
}

test('withdrawal fences an in-flight answer and copied bytes through restart, purge and restore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'withdrawal-')), path = join(dir, 'live.db'), backup = join(dir, 'backup.db');
  const rawExport = join(dir, 'export.md'), hold = join(dir, 'hold.md');
  let ledger: LedgerEntry[] = [], store = new EvidenceStore(path);
  const peer = new EvidenceStore(join(dir, 'peer.db'));
  const embedder = new TrigramEmbedder();
  const authority = () => ({ ledger, head: ledgerHead(ledger) });
  const options = () => ({ store, reader: filter(ledger).reader, now: () => NOW, ledger: () => ledger });
  const memoryAt = (name: string) => new Memory({ root: join(dir, name), role: 'operator', clock: new ManualClock(NOW),
    trust: { project: PROJECT, policyVersion: POLICY, isAuthentic: () => true, mayUse: () => true, independent: (reviewer, writers) => !writers.includes(reviewer) },
    guard: new HoldoutGuard(holdoutFile([{ id: 'case-1', keys: ['c'.repeat(40)], texts: ['A different sealed case.'] }], 'synthetic-salt')) });
  const memory = memoryAt('memory');
  try {
    store.putDecisions([KEY, 'src_copy', 'src_other'].flatMap(grant));
    for (const doc of [source(KEY, raw), source('src_copy', raw), source('src_other', other)]) {
      store.putSource(doc, { purpose: PURPOSE, now: NOW, ledger });
    }
    peer.putDecisions(grant('src_other'));
    peer.putSource(source('src_other', other), { purpose: PURPOSE, now: NOW, ledger });
    assert.equal(await store.embedAll(embedder, () => filter(ledger)), 3);
    const lookup = addLesson(memory);
    assert.equal(lookup(ledger).length, 1);
    let cache = memory.taskCache('task_aaaaaaaa');
    cache.put('copy', MARKER, { sources: [{ key: 'src_copy', file: sha256(raw) }], lessons: [] }, 60_000);
    assert.ok(cache.get('copy', () => ledger, () => true));
    memory.close(); // Close every SQLite handle before making the disposable standalone copies.
    cpSync(join(dir, 'memory'), join(dir, 'memory-restored'), { recursive: true, errorOnExist: true, force: false });
    cache = memory.taskCache('task_aaaaaaaa');
    const queryVector = { model: embedder.model, query: (await embedder.embed([MARKER]))[0]! };
    const seen = store.search(MARKER, filter(ledger), 20, queryVector).hits.filter((hit) => hit.fileDigest === sha256(raw));
    assert.equal(seen.length, 2);
    const rawKeys: string[] = [];
    const keyProbe = new Proxy(store, { get(t, k) {
      if (k === 'cacheKey') return (...args: Parameters<EvidenceStore['cacheKey']>) => {
        const key = t.cacheKey(...args); rawKeys.push(key); return key;
      };
      const v: unknown = Reflect.get(t, k, t);
      return typeof v === 'function' ? v.bind(t) : v;
    } });
    // Retain the actual generated key so the pre-withdrawal row can be checked directly.
    assert.equal((await ask(Q, { ...options(), store: keyProbe })).status, 'answered');
    assert.ok(store.cachedAnswers && store.cached(rawKeys[0]!));
    store.close();
    copyFileSync(path, backup);
    writeFileSync(rawExport, raw, { mode: 0o600 });
    writeFileSync(hold, raw, { mode: 0o600 });
    store = new EvidenceStore(path);
    const fence = new EvidenceStore(path);
    let elapsed = -1;
    const reranker = { local: true as const, model: 'synthetic', score: async (_q: string, passages: string[]) => {
      const t = performance.now();
      ledger = appendRevocation(ledger, { sourceKey: KEY, contentDigest: sha256(raw), reason: 'synthetic', actor: 'operator-1', uses: ['retrieval'], at: NOW });
      const result = fence.fenceWithdrawals(ledger);
      assert.equal(result.cachedAnswers, 1);
      assert.throws(() => store.search(MARKER, filter([])), /older than this index/);
      assert.equal(store.recheck(seen[0]!.chunkId, filter(ledger)), null);
      elapsed = performance.now() - t;
      return passages.map(() => 1);
    } };
    try {
      const pending = await ask(Q, { ...options(), reranker, useCache: false });
      assert.ok(elapsed >= 0);
      assert.ok(!JSON.stringify(pending).includes(MARKER));
      assert.equal(fence.cached(rawKeys[0]!), undefined);
    } finally { fence.close(); }
    assert.equal(cache.get('copy', () => ledger, () => true), null);
    assert.equal(lookup(ledger).length, 0);
    const recovered = memoryAt('memory-restored');
    try {
      const current = () => verifiedWithdrawal(authority());
      assert.throws(() => verifiedWithdrawal({ ...authority(), ledger: [] }), /current authority/);
      // The copied image is private and is never offered to readers with its own ledger.
      assert.equal(lookupFor(recovered, current).length, 0);
      assert.equal(recovered.taskCache('task_aaaaaaaa').get('copy', current, () => true), null);
      const replay = recovered.purge(current);
      assert.deepEqual([replay.complete, replay.stores.experience?.removed, replay.stores['task_cache']?.removed], [true, 1, 1]);
      assert.equal(lookupFor(recovered, current).length, 0);
    } finally { recovered.close(); }
    assert.equal(readFileSync(join(dir, 'memory-restored', 'experience.sqlite')).includes(MARKER), false);

    // Reopen after the fence with physical cleanup still outstanding.
    store.close();
    store = new EvidenceStore(path);
    assert.throws(() => store.search(MARKER, filter([])), /older than this index/);
    const t = performance.now();
    const purge = store.purge(ledger, NOW), memoryPurge = memory.purge(() => ledger);
    assert.deepEqual([purge.sources, purge.chunks, purge.vectors, purge.remaining], [2, 2, 2, 0]);
    assert.deepEqual([memoryPurge.stores['task_cache']?.removed, memoryPurge.stores.experience?.removed, memoryPurge.complete], [1, 1, true]);
    assert.equal(store.purge(ledger, NOW).sources, 0);
    assert.throws(() => store.purge([], NOW), /older than this index/);
    assert.equal(readFileSync(path).includes(MARKER), false);

    const target = join(dir, 'restored.db'), sha = sha256(readFileSync(backup));
    assert.throws(() => restoreEvidenceBackup({ snapshot: backup, target, digest: sha256('wrong'), now: () => NOW, authority }), /digest differs/);
    assert.throws(() => restoreEvidenceBackup({ snapshot: backup, target, digest: sha, now: () => NOW,
      authority: () => ({ ...authority(), ledger: [] }) }), /current authority/);
    let handoff = 0;
    assert.throws(() => restoreEvidenceBackup({ snapshot: backup, target, digest: sha, now: () => NOW, authority: () => {
      if (handoff++ === 0) return authority();
      const newer = appendRevocation(ledger, { sourceKey: 'src_other', actor: 'operator-1', at: NOW, uses: 'all', reason: 'synthetic' });
      return { head: ledgerHead(newer), ledger: newer };
    } }), /cleanup against the current authority/);
    assert.equal(existsSync(target), false);
    const corrupt = join(dir, 'corrupt.db');
    writeFileSync(corrupt, Buffer.from('not SQLite'), { mode: 0o600 });
    assert.throws(() => restoreEvidenceBackup({ snapshot: corrupt, target, digest: sha256(readFileSync(corrupt)), now: () => NOW, authority }));
    assert.equal(existsSync(target), false);

    const restoredReceipt = restoreEvidenceBackup({ snapshot: backup, target, digest: sha, now: () => NOW, authority });
    assert.deepEqual([restoredReceipt.sources, restoredReceipt.cachedAnswers, restoredReceipt.remaining], [2, 1, 0]);
    assert.throws(() => restoreEvidenceBackup({ snapshot: backup, target, digest: sha, now: () => NOW, authority }), /target exists/);
    const restored = new EvidenceStore(target);
    try {
      for (const checked of [store, restored, peer]) {
        assert.equal(checked.search(MARKER, filter(ledger)).hits.length, 0);
        assert.ok(checked.search(MARKER, filter(ledger), 20, queryVector).hits.every((hit) => hit.fileDigest !== sha256(raw)));
        assert.ok(checked.search('harbour ledger', filter(ledger)).hits.some((hit) => hit.sourceId === 'src_other'));
        for (const hit of seen) assert.equal(checked.recheck(hit.chunkId, filter(ledger)), null);
        assert.equal(checked.cached(rawKeys[0]!), undefined);
      }
      assert.equal(readFileSync(target).includes(MARKER), false);
    } finally { restored.close(); }
    const clean = (removed: number) => ({ status: 'purged' as const, removed, remaining: 0, denied: true });
    const report = withdrawalReceipt({
      authority: authority(), owner: 'operator-1', policy: 'withdrawal/1', completedAt: NOW,
      denyMs: Number(elapsed.toFixed(2)), cleanupMs: Number((performance.now() - t).toFixed(2)),
      holdings: {
        'extracted-text': clean(purge.chunks), 'lexical-index': clean(purge.sources), vectors: clean(purge.vectors),
        'cached-answers': clean(restoredReceipt.cachedAnswers), lessons: clean(memoryPurge.stores.experience!.removed),
        'task-cache': clean(memoryPurge.stores['task_cache']!.removed),
        evaluations: { status: 'unavailable', removed: 0, remaining: null, denied: false },
        exports: { status: 'unmanaged', removed: 0, remaining: 1, denied: false },
        backups: { status: 'legal-hold', removed: 0, remaining: 1, denied: true },
      },
    });
    assert.equal(report.cleanupVerified, false);
    assert.equal(report.accessVerified, false);
    assert.equal(withdrawalReceipt({ ...report, authority: authority(), holdings: {} }).holdings.vectors.status, 'unknown');
    assert.ok([rawExport, hold, backup].every((file) => readFileSync(file).includes(MARKER)));
    assert.ok(!JSON.stringify(report).includes(MARKER));
    console.log(JSON.stringify(report));
  } finally { store.close(); peer.close(); memory.close(); rmSync(dir, { recursive: true, force: true }); }
});
