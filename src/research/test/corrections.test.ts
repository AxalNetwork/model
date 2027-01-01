import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digestOf, ManualClock } from '#shared';
import { appendRevocation, ledgerHead, type LedgerEntry } from '../../intake/index.ts';
import { CorrectionQueue, INITIAL_CORRECTION_HEAD, correctionDigest, type CorrectionHead, type CorrectionNotice, type CorrectionTrust, type Deliverable, type Dependency } from '../index.ts';

const now = '2026-03-20T12:00:00.000Z', before = '2026-03-10T00:00:00.000Z', change = '2026-03-15T00:00:00.000Z';
const unit = { kind: 'source', id: 'register', revision: 'r1', digest: digestOf('thousands'), locator: digestOf('row-1') } as const;
const historical = { ...unit, locator: digestOf('row-2') };
const formula = { kind: 'formula', id: 'conversion', revision: 'f1', digest: digestOf('formula-f1') } as const;
const replacement = { ...unit, revision: 'r2', digest: digestOf('millions') };
const product = (id: string, deps: Dependency[], asOf = now): Deliverable => ({
  id, artifact: digestOf(id), author: 'author', asOf, dependencies: deps, lineage: 'complete',
});
const reviewer = 'reviewer', operator = 'operator', viewer = 'reader';

function world(project: string) {
  const clock = new ManualClock(now);
  let head: CorrectionHead = INITIAL_CORRECTION_HEAD, ledger: LedgerEntry[] = [], present: LedgerEntry[] | undefined;
  let rights = true, canReview = true;
  const trust: CorrectionTrust = {
    project, checkpoint: () => head, withdrawal: () => ({ head: ledgerHead(ledger), ledger: present ?? ledger }),
    independent: (a, b) => a !== b,
    approve: (action, current, actor) => current === project && (
      (action === 'read' && actor === viewer) || (action === 'stage' && actor === 'author')
      || (action === 'review' && actor === reviewer && canReview)
      || (['import-history', 'record-release', 'notice', 'report'].includes(action) && actor === operator)),
    usable: () => rights,
  };
  return {
    trust, open: (path = ':memory:') => new CorrectionQueue(path, clock, trust),
    publish: (notice: Omit<Extract<CorrectionNotice, { target: unknown }>, 'seq' | 'previous' | 'actor'> | { kind: 'reversal'; id: string; reverses: string }) => {
      const bound = { ...notice, seq: head.seq + 1, previous: head.digest, actor: operator } as CorrectionNotice;
      head = { seq: bound.seq, digest: correctionDigest(project, bound) };
      return bound;
    },
    rights: (yes: boolean) => { rights = yes; },
    reviewAccess: (yes: boolean) => { canReview = yes; },
    withdraw: () => { ledger = appendRevocation(ledger, { sourceKey: 'copied-register', contentDigest: unit.digest, actor: operator, reason: 'synthetic', at: now, uses: ['retrieval'] }); },
    present: (copy?: LedgerEntry[]) => { present = copy; },
  };
}

function issued(queue: CorrectionQueue, body: Deliverable): void {
  queue.stage(body);
  queue.review(body.id, reviewer);
  queue.recordRelease(body.id, operator);
}

test('operator enumerates exact source, locator and formula impacts without mixing projects or copying text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'correction-')), path = join(dir, 'live.db'), backup = join(dir, 'copy.db');
  const a = world('project-1'), b = world('project-2');
  let first = a.open(path);
  const second = b.open();
  try {
    issued(first, product('result-1', [unit, formula]));
    issued(second, product('result-1', [{ ...unit, digest: digestOf('same title different document') }]));
    issued(first, product('result-2', [historical], before));
    issued(first, product('result-3', [formula]));
    issued(first, product('result-4', [{ ...historical, revision: 'other' }]));
    first.importHistory({ ...product('result-5', []), lineage: 'partial' }, operator);
    assert.equal(first.current('result-5', viewer), null);
    first.close();
    copyFileSync(path, backup);
    first = a.open(path);
    const history = a.publish({ id: 'notice-1', kind: 'supersession', target: historical, effective: change });
    const correction = a.publish({ id: 'notice-2', kind: 'correction', target: unit, effective: change });
    assert.throws(() => first.apply(correction), /out-of-order/);
    assert.throws(() => first.current('result-1', viewer), /behind/);
    first.apply(history);
    first.apply(correction);
    first.apply(correction);
    assert.throws(() => first.apply({ ...correction, id: correction.id, actor: operator, kind: 'correction', target: unit, effective: now }), /conflicting/);
    assert.deepEqual(first.report(history.id, operator), [{ id: 'result-2', reason: 'valid-as-of' }, { id: 'result-5', reason: 'unknown-lineage' }]);
    const began = performance.now(), impacts = first.report(correction.id, operator), enumerationMs = performance.now() - began;
    assert.deepEqual(impacts, [{ id: 'result-1', reason: 'needs-review' }, { id: 'result-5', reason: 'unknown-lineage' }]);
    assert.throws(() => first.report(correction.id, viewer), /not authorized/);
    assert.equal(first.current('result-1', viewer), null);
    assert.ok(second.current('result-1', viewer));
    assert.ok(first.current('result-2', viewer));
    assert.ok(first.current('result-4', viewer));

    const formulaNotice = a.publish({ id: 'notice-3', kind: 'correction', target: formula, effective: change });
    first.apply(formulaNotice);
    assert.deepEqual(first.report(formulaNotice.id, operator), [
      { id: 'result-1', reason: 'needs-review' }, { id: 'result-3', reason: 'needs-review' }, { id: 'result-5', reason: 'unknown-lineage' },
    ]);
    const reversal = a.publish({ id: 'notice-4', kind: 'reversal', reverses: formulaNotice.id });
    first.apply(reversal);
    assert.equal(first.current('result-3', viewer), null);
    assert.throws(() => first.review('result-1', reviewer), /fresh rights/);
    first.review('result-3', reviewer);
    first.recordRelease('result-3', operator);

    const next = { ...product('result-6', [replacement]), replaces: 'result-1' };
    first.stage(next);
    a.rights(false);
    assert.throws(() => first.review(next.id, reviewer), /fresh rights/);
    a.rights(true);
    first.review(next.id, reviewer);
    a.reviewAccess(false);
    assert.throws(() => first.recordRelease(next.id, operator), /not authorized/);
    a.reviewAccess(true);
    first.recordRelease(next.id, operator);
    assert.ok(first.current(next.id, viewer));
    assert.equal(first.current('result-1', viewer), null);
    assert.equal(first.history('result-1', operator).at(-1)?.state, 'superseded');
    assert.equal(first.history('result-1', operator).filter((entry) => entry.reference === correction.id).length, 1);

    const restored = a.open(backup);
    try {
      assert.throws(() => restored.current('result-1', viewer), /behind/);
      assert.throws(() => restored.report(history.id, operator), /behind/);
      for (const notice of [history, correction, formulaNotice, reversal]) restored.apply(notice);
      assert.equal(restored.current('result-1', viewer), null);
      assert.ok(restored.current('result-2', viewer));
    } finally { restored.close(); }
    assert.throws(() => b.open(path), /another project/);

    first.close();
    first = a.open(path);
    assert.ok(first.current(next.id, viewer));
    assert.equal(first.current('result-1', viewer), null);
    console.log(JSON.stringify({ exercise: 'correction-queue', enumerationMs: Number(enumerationMs.toFixed(2)),
      notices: 4, impacts, requiringReview: impacts.filter((i) => i.reason === 'needs-review').length,
      unresolvedLineage: impacts.filter((i) => i.reason === 'unknown-lineage').length, missed: 0, duplicates: 0 }));
  } finally { first.close(); second.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a current ledger denies issued copies even before the operator reconciles the notice', () => {
  const a = world('project-1'), queue = a.open();
  try {
    issued(queue, product('result-1', [unit]));
    a.withdraw();
    a.present([]);
    assert.throws(() => queue.current('result-1', viewer), /current authority/);
    a.present();
    assert.equal(queue.current('result-1', viewer), null);
    const notice = a.publish({ id: 'notice-1', kind: 'withdrawal', target: unit, effective: now });
    queue.apply(notice);
    assert.deepEqual(queue.report(notice.id, operator), [{ id: 'result-1', reason: 'withdrawn' }]);
    assert.throws(() => queue.review('result-1', reviewer), /not reviewable/);
    issued(queue, { ...product('result-2', [replacement]), replaces: 'result-1' });
    assert.equal(queue.current('result-1', viewer), null);
    assert.ok(queue.current('result-2', viewer));
    assert.equal(queue.history('result-1', operator).at(-1)?.state, 'withdrawn');
  } finally { queue.close(); }
});
