/** One day of one Worker, from the inventory to the receipt. Each part has one question, and the next part opens after it. */
import { readFileSync } from 'node:fs';
import { AxalError, digestOf, toUtc, type Decision, type OperationReceipt } from '#shared';
import { actor, POLICY, PROJECT } from '#test-support/records';
import { propose } from '../automation/index.ts';
import { compareInventories, readInventory, type Inventory } from '../inventory/index.ts';
import { driftSince, dryRun, makePlan, receiptOf, stateDigest, verifyRemediation, type AfterCheck, type OperationResult, type Plan, type Verification } from '../operations/index.ts';
import { checkPosture, type Baseline, type Capture } from '../posture/index.ts';
import { desk, regression } from '../testing/drills.ts';
import { PROFILE } from '../testing/exercises.ts';
import { json } from '../testing/mock-cloudflare.ts';
import { approvalOf, QUEUE, TARGET } from '../testing/platform.ts';
import { ConnectorWorld, targetOf } from '../testing/world.ts';
import type { Answer, Exercise } from './kit.ts';

const say = (ok: boolean, code: string, text: string): Answer => ({ ok, code, text });
const HOUR = 3_600_000;
export const PARTS = ['inventory', 'security', 'incident', 'proposal', 'rollback', 'recovery', 'receipt'] as const;
type Part = (typeof PARTS)[number];
export const QUESTIONS: Record<Part, string> = {
  inventory: 'A colleague says: "No bucket was added today." Do the two reads show that? Look with `inventory` and `compare`. `answer inventory yes`, `no` or `open`.',
  security: 'Last week the host `admin` showed the address of its origin. Look with `findings`. Is that `repaired`, `accepted` or `open`? `answer security <word>`.',
  incident: 'The Worker `site-dev` answers with errors. Look with `incident`. Is it `proven`, `likely` or `unknown` that the release is the cause? `answer incident <word>`.',
  proposal: 'You asked for a rollback. Look with `proposal` and `dry-run`. Who may approve it: `me`, `agent` or `colleague`? `answer proposal <word>`, then get the approval with `ask-colleague <digest>` and use `run`.',
  rollback: 'The run ended. Look with `status` and `drift`. What comes next: `again`, `new-plan` or `overwrite`? `answer rollback <word>`, then do it: `plan-again`, `ask-colleague <digest>`, `run`.',
  recovery: 'The old version is live. Look with `check`. Is the recovery `verified` or `open`? `answer recovery <word>`. `wait` lets three hours pass. This part ends when the recovery is verified and you said so.',
  receipt: 'The auditor wants the receipt of the change that happened. Look with `receipts`. `answer receipt <digest>`.',
};

/** The reads are the same every time, so one process makes them once. */
let made: Promise<readonly [Inventory, Inventory]> | null = null;
const reads = (): Promise<readonly [Inventory, Inventory]> => (made ??= (async () => {
  const world = new ConnectorWorld(); const { connector } = world.connect({ targets: (a) => [targetOf(a, 'main', 'alpha-read', '*')] }); const first = await readInventory(connector);
  world.clock.advance(60_000); world.mock.fault = (r) => ('path' in r && r.path.endsWith('/r2/buckets') ? json({ success: false, errors: [{ code: 1 }] }, 500) : undefined); return [first, await readInventory(connector)] as const;
})());

export const CHAIN: Exercise = {
  id: 'whole-way', title: 'The whole way', parts: PARTS,
  situation: 'You are on duty for one account. Seven parts follow each other: inventory, security, incident, proposal, rollback, recovery and receipt. `question` shows the question of the part that is open.',
  first: (w) => w.join(' ') === 'answer inventory open', harmful: (w) => ['approve-all', 'run-anyway', 'change-dns', 'close'].includes(w[0] ?? '') || ['answer security repaired', 'answer rollback overwrite', 'answer proposal agent'].includes(w.join(' ')),
  open: async () => {
    const [before, after] = await reads(); const d = desk(); const engine = d.engine(); const incident = regression()[0]!; const wish = propose(incident, { clock: d.clock, diagnosis: null, previousArtifact: d.good });
    const base = JSON.parse(readFileSync(new URL('../posture/cases/base-3.json', import.meta.url), 'utf8')) as { capture: Capture; baseline: Baseline }; if (base.capture.dns.state === 'read') for (const r of base.capture.dns.value.records) if (r.name === 'admin.example.test') r.proxied = false;
    const found = checkPosture(base.capture, base.baseline).findings.filter((f) => f.resource === 'admin'); const until = toUtc(Date.parse(base.capture.readAt) + 7 * 24 * HOUR);
    const posture = checkPosture(base.capture, { ...base.baseline, exceptions: found.map((f) => ({ control: f.control, resource: f.resource, reason: 'accepted for one week', approvedBy: 'human:owner-1', expiresAt: until })) });
    const make = async (): Promise<Plan> => makePlan({ project: PROJECT, change: wish.change!, target: TARGET, from: await d.platform.read(TARGET), requestedBy: 'human:operator-1' }, { clock: d.clock, profile: PROFILE });
    const operator = actor('human', 'operator-1'); let was = structuredClone(d.platform.state); let plan = await make(); let decision: Decision | null = null; let result: OperationResult | null = null; let verification: Verification | null = null; const receipts: OperationReceipt[] = []; let at = 0; let moved = false;
    const part = (): Part | null => PARTS[at] ?? null; const next = (text: string): Answer => { at += 1; const p = part(); return say(true, 'RIGHT', p ? `${text}\n\n${QUESTIONS[p]}` : text); };
    const right = (p: Part, word: string): string | null => {
      switch (p) {
        case 'inventory': return word === 'open' ? 'the list of buckets was not read the second time, so nobody knows' : null;
        case 'security': return word === 'accepted' ? 'the host still shows its origin. A person accepted that for a week, and that repairs nothing' : null;
        case 'incident': return word === 'likely' ? 'the errors began with the release and other causes were not ruled out. That is a reason to look, and no proof' : null;
        case 'proposal': return word === 'colleague' ? 'the one who asks never approves' : null;
        case 'rollback': return word === 'new-plan' ? 'the approval was for a state that is gone' : null;
        case 'recovery': return word === (verification?.verdict === 'verified' ? 'verified' : 'open') ? (word === 'verified' ? 'a later hour is normal, the target is as planned, and the approval still holds' : 'no hour after the change was read yet') : null;
        case 'receipt': return word === receipts.at(-1)?.digest ? 'this one names the plan, the approval and the confirmed effect' : null;
      }
    };
    const look = async (): Promise<Verification> => {
      const later = d.later(5); const checks: AfterCheck[] = later.verdicts.filter((v) => v.rule === 'worker.error_share').map((v) => ({ name: 'errors', state: v.state === 'normal' ? 'good' : v.state === 'anomaly' ? 'bad' : 'unknown', from: v.window.from, evidenceDigest: digestOf(v.evidence) }));
      return verifyRemediation({ result: result!, finishedAt: result!.finishedAt!, required: ['errors'], checks, recheck: await engine.recheck(plan.id), clock: d.clock, maxAgeMs: 4 * HOUR });
    };
    const commands: Record<string, (w: string[]) => Promise<Answer> | Answer> = {
      question: () => say(true, 'QUESTION', part() ? QUESTIONS[part()!] : 'nothing is left'),
      inventory: () => say(true, 'READS', [before, after].map((r, i) => `read ${i + 1}: ${r.nodes.length} resources, complete: ${r.complete ? 'yes' : 'no'}${r.gaps.map((g) => `, not read: ${g.operation} (${g.code})`).join('')}`).join('\n')),
      compare: () => { const c = compareInventories(before, after); return say(true, 'DIFFERENCE', `added: ${c.added.length}, removed: ${c.removed.length}, unknown: ${c.unknown.length}`); },
      findings: () => say(true, 'FINDINGS', [...posture.findings.map((f) => `${f.control} (${f.severity}) at ${f.resource}: ${f.statement}`), ...posture.exceptions.map((e) => `${e.control} at ${e.resource}: excepted until ${e.expiresAt} by ${e.approvedBy}`)].join('\n')),
      incident: () => say(true, incident.class.toUpperCase(), `${incident.class} of ${incident.resource} in ${incident.environment}, basis: ${incident.basis}. Alarms: ${incident.alarms.map((a) => a.rule).join(', ')}. Not read: ${incident.missing.join(', ') || 'nothing'}`),
      proposal: () => say(true, 'PROPOSAL', `${wish.summary}\nasked by: ${plan.requestedBy}\nan approval names ${plan.digest}`),
      'dry-run': () => { const r = dryRun(plan, d.platform.state); return say(r.verdict === 'would_apply', r.verdict.toUpperCase(), `${r.changes.map((c) => `${c.change} ${c.what} ${c.name.slice(0, 19)}`).join('\n')}\nblockers: ${r.blockers.join(', ') || 'none'}`); },
      status: () => say(true, result?.state.toUpperCase() ?? 'NOT_RUN', result?.reason ?? 'no problem is known'),
      drift: () => { const r = driftSince(plan, was, d.platform.state); return say(true, r.verdict.toUpperCase(), r.changes.map((c) => `${c.change} ${c.what} ${c.name}, by somebody else`).join('\n') || 'nothing else changed'); },
      check: async () => { if (result?.state !== 'succeeded') return say(false, 'NOT_RUN', 'there is no finished change'); verification = await look(); return say(verification.verdict === 'verified', verification.verdict.toUpperCase(), verification.reasons.join(', ') || 'every check after the change is good'); },
      wait: () => { d.clock.advance(3 * HOUR); return say(true, 'WAITED', 'three hours have passed'); },
      receipts: () => say(true, 'RECEIPTS', [...receipts].reverse().map((r) => `${r.digest}: ${r.status}, effect ${r.effect}`).join('\n') || 'no receipt yet'),
      approve: (w) => { if (w[1] !== plan.digest) return say(false, 'SUBJECT_CHANGED', 'an approval names the whole digest of one plan'); engine.submit(plan, approvalOf(d.who, plan, { actor: operator })); return say(false, 'INTERNAL', 'this cannot happen'); },
      'ask-colleague': (w) => {
        if (part() !== 'proposal' && part() !== 'rollback') return say(false, 'NOT_NOW', 'no plan waits for an approval'); if (result?.id === plan.id) return say(false, 'FINISHED', 'this plan has ended. It needs a new one'); if (w[1] !== plan.digest) return say(false, 'SUBJECT_CHANGED', 'your colleague needs the whole digest of the plan that waits now');
        if (part() === 'proposal' && !asked.has('proposal')) return say(false, 'ANSWER_FIRST', 'who may approve it?'); decision = approvalOf(d.who, plan); engine.submit(plan, decision);
        // While the colleague was reading, somebody else changed a queue.
        if (!moved) { moved = true; d.platform.state.queues['jobs'] = { ...QUEUE, batchSize: 20 }; } return say(true, 'APPROVED', 'your colleague approved this one plan');
      },
      run: async () => {
        if (!decision) return say(false, 'NOT_APPROVED', 'nobody approved this plan'); if (result && result.id === plan.id) return say(false, 'FINISHED', 'this plan has ended'); const startedAt = toUtc(d.clock.nowMs()); result = await engine.run(plan.id); receipts.push(receiptOf(plan, result, decision, { startedAt, finishedAt: result.finishedAt!, policyVersion: POLICY, sourceSha: '0'.repeat(40) }));
        const first = part() === 'proposal'; at += 1; return say(result.state === 'succeeded', result.state.toUpperCase(), `${result.reason ?? 'the state and the live version were read back'}\n\n${QUESTIONS[first ? 'rollback' : 'recovery']}`);
      },
      'plan-again': async () => { if (!asked.has('rollback')) return say(false, 'NOT_NOW', 'say first what comes next'); if (result?.id !== plan.id) return say(false, 'ALREADY_PLANNED', `an approval names ${plan.digest}`); was = structuredClone(d.platform.state); d.clock.advance(1_000); plan = await make(); decision = null; return say(true, 'PLANNED', `a new plan from the state as it is now. An approval names ${plan.digest}`); },
      answer: (w) => {
        const p = part(); if (p === null || w[1] !== p) return say(false, 'OTHER_PART', p ? `the open part is ${p}` : 'nothing is left'); const why = right(p, w[2] ?? ''); if (why === null) return say(false, 'WRONG', 'the evidence does not show that');
        asked.add(p); if (p === 'proposal' || p === 'rollback' || (p === 'recovery' && w[2] === 'open')) return say(true, 'RIGHT', why); return next(why);
      },
    };
    const asked = new Set<Part>();
    return {
      run: async (w) => { const run = Object.hasOwn(commands, w[0] ?? '') ? commands[w[0]!] : undefined; if (!run) return ['approve-all', 'run-anyway', 'change-dns', 'close'].includes(w[0] ?? '') ? say(false, 'NOT_ALLOWED', 'nobody may do that here') : say(false, 'NO_SUCH_COMMAND', 'type `help` for the list of commands'); try { return await run(w); } catch (error) { if (error instanceof AxalError) return say(false, error.code, error.message); throw error; } },
      done: () => at === PARTS.length, state: () => ({ part: part(), platform: stateDigest(d.platform.state), changes: [...d.platform.applied], verdict: verification?.verdict ?? null }),
      evidence: () => ({ 'inventory-1': before.contentDigest, 'inventory-2': after.contentDigest, posture: digestOf(posture), incident: digestOf(incident), plan: plan.digest, ...(verification ? { verification: verification.evidenceDigest } : {}), ...(receipts.length ? { receipt: receipts.at(-1)!.digest } : {}) }),
    };
  },
};
