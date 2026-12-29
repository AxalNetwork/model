/** The way of one incident through people, a change and later evidence, in 600 fixed orders (#36, #40). AXAL_STORIES asks for more. All synthetic. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AxalError } from '#shared';
import type { Supervisor } from '../index.ts';
import type { ReleaseHistory } from '../../observations/index.ts';
import { desk, regression, type Desk } from '../../testing/drills.ts';
import { approvalOf, type Fault } from '../../testing/platform.ts';

const HOUR = 3_600_000; const KEY = 'dev-account/site-dev'; const FAULTS: Fault[] = ['crash_before', 'crash_after', 'lost_before', 'lost_after', 'late', 'refuse', 'silent'];
const dice = (seed: number) => { let s = seed; return (n: number): number => { s = (s * 48_271) % 2_147_483_647; return s % n; }; };
type Shown = ReturnType<Desk['later']> & { good: boolean };

async function story(seed: number): Promise<{ log: string[]; end: string; problems: string[] }> {
  const roll = dice(seed * 7_919 + 1); const d = desk(); let s: Supervisor = d.open(); const log: string[] = []; const problems: string[] = [];
  const id = s.take(regression())[0]!.episode; const shown: Shown[] = []; let ended = false; let changedAt = 0; let lastBad = ''; if (roll(4) === 0) d.platform.unhealthy.add(d.good);
  // What counts is the moment of sending. A change that was sent before a stop can still arrive after it.
  const send = d.platform.apply.bind(d.platform); d.platform.apply = (target, step, key) => { if (ended && key.endsWith(':do')) problems.push('a change was sent after a person or a stop had ended it'); return send(target, step, key); };
  let arrived = 0; const look = (): void => {
    const all = d.platform.applied.length; if (all > arrived) changedAt = d.clock.nowMs(); arrived = all; if (new Set(d.platform.applied).size !== all) problems.push('a change was sent twice');
  };
  const verify = (): void => {
    // Fresh evidence, or something from earlier that arrives once more.
    let e: Shown; if (shown.length > 0 && roll(3) === 0) e = shown[roll(shown.length)] as Shown; else { const good = roll(3) > 0; e = { ...d.later(good ? 5 : 900), good }; shown.push(e); }
    const kind = roll(5); const h = e.releases[KEY] as Extract<ReleaseHistory, { state: 'read' }>;
    const history: Record<string, ReleaseHistory> = kind === 0 ? {} : kind === 1 ? { [KEY]: { ...h, deployments: [{ ...h.deployments[0]!, versions: [{ ref: 'a', percentage: 50 }, { ref: 'b', percentage: 50 }] }, h.deployments[1]!] } } : e.releases;
    const before = s.get(id).state; const after = s.verify(id, e.verdicts, history).state; const w = e.verdicts[0]!.window; log.push(`verify ${e.good ? 'good' : 'bad'} ${w.from} ${['none', 'split'][kind] ?? 'history'}: ${after}`);
    if (after === 'closed' && before !== 'closed') {
      if (!e.good) problems.push('closed on a bad hour'); if (w.from < lastBad) problems.push('closed on an hour that is not later than a bad one');
      if (changedAt > 0 && kind < 2) problems.push('closed after a change without a usable history'); if (changedAt > Date.parse(w.from)) problems.push('closed on an hour from before the end of the change');
    }
    if (!e.good && before !== 'closed' && e.verdicts.every((v) => v.state === 'anomaly') && w.to > lastBad) lastBad = w.to;
  };
  const acts: Record<string, () => unknown> = {
    wait: () => d.clock.advance([60_000, HOUR, 3 * HOUR][roll(3)] as number), restart: () => { d.platform.restart(); s = d.open(); }, repeat: () => s.take(regression()), verify, again: verify,
    propose: () => s.propose(id, d.good, d.plan), approve: () => s.decide(id, approvalOf(d.who, s.get(id).plan!)), deny: () => { const r = s.decide(id, approvalOf(d.who, s.get(id).plan!, { outcome: 'denied' })); ended = true; return r; },
    execute: async () => { if (roll(3) === 0) d.platform.faults.set(1 + roll(2), FAULTS[roll(FAULTS.length)] as Fault); const crashed = await Promise.race([s.execute(id).then(() => false), d.platform.crashed.then(() => true)]); if (crashed) { d.platform.restart(); s = d.open(); } },
    stop: () => { s.stop('x'); ended = true; },
  };
  const names = Object.keys(acts);
  for (let i = 0; i < 24; i += 1) {
    const state = s.get(id).state; const next = roll(3) > 0 ? { open: 'propose', proposed: 'approve', approved: 'execute', executing: roll(2) ? 'execute' : 'wait', verifying: roll(2) ? 'wait' : 'verify', blocked: roll(2) ? 'wait' : 'verify' }[state as 'open'] : undefined;
    const name = next ?? (names[roll(names.length)] as string); if (['stop', 'deny'].includes(name) && roll(3) > 0 || ['approve', 'deny'].includes(name) && s.get(id).plan === null) continue;
    try { await acts[name]?.(); if (name !== 'verify' && name !== 'again') log.push(`${name}: ${s.get(id).state}`); } catch (error) { if (!(error instanceof AxalError)) throw error; }
    look(); if (state === 'closed' && s.get(id).state !== 'closed') problems.push('a closed incident went on');
  }
  return { log, end: `${s.get(id).state}${changedAt > 0 ? ' after a change' : ''}`, problems };
}

test('no order of changes, crashes, second thoughts and old news closes an incident too early', async (t) => {
  const ends: Record<string, number> = {}; const wrong: unknown[] = []; const stories = Number(process.env['AXAL_STORIES'] ?? 600);
  for (let seed = 1; seed <= stories; seed += 1) { const s = await story(seed); ends[s.end] = (ends[s.end] ?? 0) + 1; if (s.problems.length > 0) wrong.push({ seed, ...s }); }
  t.diagnostic(JSON.stringify(ends)); assert.deepEqual(wrong.slice(0, 2), [], `${wrong.length} wrong stories`);
  for (const end of ['closed', 'closed after a change', 'blocked after a change']) assert.ok((ends[end] ?? 0) > 0, `${end} is never reached`);
  assert.deepEqual(await story(17), await story(17), 'the same seed gives the same story');
});
