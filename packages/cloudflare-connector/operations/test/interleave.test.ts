/** Two processes on one operation, with crashes, lost answers and people who change their mind, in 400 fixed orders. All synthetic. AXAL_STORIES asks for more. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stateDigest, type MockExecutor, OperationEngine } from '../index.ts';
import { lab, type Lab } from '../../testing/exercises.ts';
import { approvalOf, buildArtifact, fullChange, type Fault } from '../../testing/platform.ts';

const dice = (seed: number) => { let s = seed; return (n: number): number => { s = (s * 48_271) % 2_147_483_647; return s % n; }; };
const FAULTS: Fault[] = ['refuse', 'lost_before', 'lost_after', 'late', 'silent'];
type Story = { seed: number; log: string[]; end: string; reason: string | null; served: string; problems: string[] };

/** One story. Each call to the service is a point at which somebody else may act. The same seed gives the same story. */
async function story(seed: number): Promise<Story> {
  const roll = dice(seed * 7_919 + 1); const l: Lab = lab(); const log: string[] = []; const problems: string[] = []; const plan = await l.plan(fullChange('next'));
  if (roll(4) === 0) { l.platform.unhealthy.add(buildArtifact('next').digest); log.push('unhealthy'); }
  for (let i = 0; i < roll(3); i += 1) { const [nth, fault] = [1 + roll(7), FAULTS[roll(FAULTS.length)] as Fault]; l.platform.faults.set(nth, fault); log.push(`${fault} at ${nth}`); }
  let foreign = false; let ended = false; let sentAfterEnd = 0; let budget = 1 + roll(4); const others: Promise<unknown>[] = [];
  // `me` is the process that makes the call. While it sleeps, the other one can take over and go on to an end.
  const events: Record<string, (me: string) => unknown> = {
    overtake: async (me) => { const heir = me === 'engine-1' ? second : first; l.clock.advance(61_000); for (let i = 0; i < 1 + roll(3); i += 1) { await heir.run(plan.id).catch(() => null); settle(); l.clock.advance(roll(2) * 130_000); } },
    sicken: () => { l.platform.unhealthy.add(buildArtifact('next').digest); },
    sleep: () => { l.clock.advance(61_000); }, long: () => { l.clock.advance(130_000); },
    other: (me) => { others.push((me === 'engine-1' ? second : first).run(plan.id).catch(() => null)); },
    cancel: () => { first.cancel(plan.id, 'x'); ended = true; }, stop: () => { first.stop('x'); ended = true; },
    revoke: () => { l.who.revoked.add(decision.digest); ended = true; },
    foreign: () => { l.platform.state.routes = ['elsewhere.example.test/*']; foreign = true; },
  };
  const names = Object.keys(events); const meanwhile = async (me: string, at: string): Promise<void> => { if (budget > 0 && roll(4) === 0) { budget -= 1; const name = names[roll(names.length)] as string; log.push(`${name} at ${at} of ${me}`); await events[name]?.(me); } };
  let known: string | null = null;
  const settle = (): void => { const r = first.result(plan.id); if (['succeeded', 'recovered', 'refused', 'needs_person'].includes(r.state)) { const now = `${r.state} ${r.reason}`; if (known !== null && known !== now) problems.push(`the end changed from ${known} to ${now}`); known ??= now; } };
  const portOf = (me: string): MockExecutor => ({ kind: 'mock',
    read: async (t) => { await meanwhile(me, 'read'); const r = await l.platform.read(t); await meanwhile(me, 'after read'); if (roll(40) === 0) { log.push('read fails'); throw new Error('timeout'); } return r; },
    apply: async (t, s, k) => { if (ended && k.endsWith(':do')) sentAfterEnd += 1; const r = await l.platform.apply(t, s, k); await meanwhile(me, 'after apply'); return r; },
    probe: async (t) => { const r = await l.platform.probe(t); await meanwhile(me, 'after probe'); return r; } });
  const engine = (holder: string): OperationEngine => new OperationEngine({ db: l.db, port: portOf(holder), rules: l.who.rules, clock: l.clock, holder, scopeIsCurrent: () => true });
  const [first, second] = [engine('engine-1'), engine('engine-2')]; const decision = approvalOf(l.who, plan); first.submit(plan, decision);
  for (let i = 0; i < 12; i += 1) { await (roll(2) === 0 ? first : second).run(plan.id).catch(() => null); settle(); await Promise.all(others.splice(0)); settle(); if (known !== null && i > 8) break; l.clock.advance(130_000); }
  const r = first.result(plan.id); const digest = stateDigest(l.platform.state);
  if (known === null) problems.push(`no end: ${r.state} ${r.reason}`);
  if (sentAfterEnd > 0) problems.push('a change was sent after somebody ended it');
  if (new Set(l.platform.applied).size !== l.platform.applied.length) problems.push('a change was sent twice');
  if (!foreign && r.state === 'succeeded' && digest !== plan.desired.digest) problems.push('called a success, and the new state is not there');
  if (!foreign && (r.state === 'recovered' || r.state === 'refused') && digest !== plan.previous.digest) problems.push(`called ${r.state}, and the old state is not there`);
  return { seed, log, end: r.state, reason: r.reason, served: digest, problems };
}

const stories = Number(process.env['AXAL_STORIES'] ?? 400);
test('no order of crashes, lost answers and second thoughts gives a wrong end, a double change or one after a "no"', async (t) => {
  const ends: Record<string, number> = {}; const wrong: Story[] = [];
  for (let seed = 1; seed <= stories; seed += 1) { const s = await story(seed); ends[s.end] = (ends[s.end] ?? 0) + 1; if (s.problems.length > 0) wrong.push(s); }
  t.diagnostic(JSON.stringify(ends)); assert.deepEqual(wrong.slice(0, 3), [], `${wrong.length} wrong stories`);
  for (const end of ['succeeded', 'recovered', 'refused', 'needs_person']) assert.ok((ends[end] ?? 0) > 0, `${end} is hardly reached`);
  assert.deepEqual(await story(17), await story(17), 'the same seed gives the same story');
});
