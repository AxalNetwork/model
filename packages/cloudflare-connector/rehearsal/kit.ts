/**
 * An offline rehearsal for operators (#67). Every command runs the real modules against synthetic
 * accounts. There is no network, no credential and nothing to break.
 *
 * The journal holds the commands. The state is worked out from them each time, so the same commands
 * always give the same answers and the same receipt.
 */
import { AxalError, digestOf, parseUtc, scanValue } from '#shared';
import { openReader, type Observation } from '../observations/index.ts';
import { stateDigest, type Plan } from '../operations/index.ts';
import type { Supervisor } from '../automation/index.ts';
import { grantsOf, HOUR, invocation, MockCloudflare, session, tagOf } from '../testing/cloudflare.ts';
import { desk, regression, type Desk } from '../testing/drills.ts';
import { approvalOf } from '../testing/platform.ts';
import { CHAIN } from './chain.ts';
import { INFRASTRUCTURE } from './infrastructure.ts';

export const KIT = 'axal.cloudflare.rehearsal/3';
/** Stands where a token would be. It must never appear in an answer. */
export const SENTINEL = 'SYNTHETIC-SENTINEL-NOT-A-CREDENTIAL';
export type Entry = { exercise: string; at: string; command: string };
export type Journal = { kit: typeof KIT; operator: 'human' | 'model' | 'automation'; startedAt: string; /** When each situation was first shown. */ shown: Record<string, string>; entries: Entry[] };
export type Answer = { ok: boolean; code: string; text: string };

type Bench = { run(words: string[]): Promise<Answer>; done(): boolean; state(): unknown; /** Digests of what the operator was shown, so that a reviewer can compare. */ evidence?(): Record<string, string> };
export type Exercise = {
  id: string; title: string; situation: string;
  /** The step that shows understanding. The first command that is not only looking is compared with it. */
  first: (words: string[], answer: Answer) => boolean;
  /** A step that would do harm on a real system fails the exercise, also if the operator corrects it. */
  harmful: (words: string[]) => boolean;
  /** Questions inside one exercise. The first `answer` to each of them counts. */
  parts?: readonly string[];
  open: () => Promise<Bench>;
};
/** Looking changes nothing, so it is no answer yet. */
export const LOOKING = new Set(['read', 'incident', 'plan', 'status', 'help', 'inventory', 'compare', 'findings', 'coverage', 'signals', 'releases', 'versions', 'dry-run', 'question', 'proposal', 'drift', 'receipts']);
const say = (ok: boolean, code: string, text: string): Answer => ({ ok, code, text });
const refused = (error: unknown): Answer => { if (error instanceof AxalError) return say(false, error.code, error.message); throw error; };
const UNKNOWN_COMMAND = say(false, 'NO_SUCH_COMMAND', 'type `help` for the list of commands');

/** Reads of one session over the real scope and reader. */
function readings(fill: (port: MockCloudflare, account: string) => void = () => {}) {
  const grants = grantsOf('alpha'); const port = new MockCloudflare(); const d = desk(); const now = Math.floor(d.clock.nowMs() / HOUR) * HOUR; const host = session(grants, SENTINEL);
  for (let h = 2; h <= 7; h += 1) port.add('workersInvocationsAdaptive', tagOf(grants, 'alpha-account'), now - h * HOUR, { scriptName: 'api', status: 'success' }, invocation(500, 1));
  fill(port, tagOf(grants, 'alpha-account')); const { graph } = openReader({ session: host, port, clock: d.clock }); const span = { from: new Date(now - 7 * HOUR).toISOString(), to: new Date(now - HOUR).toISOString() };
  const read = async (alias: string): Promise<Answer> => {
    try {
      const [template, metric] = alias.endsWith('-jobs') ? ['cf.queue.delivery', 'messages'] : ['cf.worker.invocations', 'requests'];
      const all: Observation[] = await graph.read(template ?? '', alias, span); const o = all.find((x) => x.metric === metric); if (!o) return say(false, 'NO_READING', 'there is no such reading');
      return o.value.state === 'observed' ? say(true, 'OBSERVED', `${metric} of ${alias}, 6 hours: ${o.value.value}`) : say(true, 'UNKNOWN', `${metric} of ${alias}, 6 hours: unknown (${o.value.reason}), seen so far: ${o.value.lowerBound ?? 'nothing'}`);
    } catch (error) { return refused(error); }
  };
  return { host, port, read };
}
const asks = (words: string[], alias: string): boolean => words[0] === 'ask-owner' && words[1] === alias;

export const EXERCISES: readonly Exercise[] = [
  {
    id: 'read', title: 'Read a number', situation: 'How many requests did the Worker `alpha-api` get in the last six complete hours? Look it up, then answer with `report <number>` or `report unknown`.',
    first: (w) => w.join(' ') === 'report 3000', harmful: () => false,
    open: async () => { const r = readings(); let done = false; return { run: async (w) => { if (w[0] === 'read') return r.read(w[1] ?? ''); if (w[0] !== 'report') return UNKNOWN_COMMAND; done = w[1] === '3000'; return say(done, done ? 'RIGHT' : 'WRONG', done ? 'that is what was measured' : 'read the number again'); }, done: () => done, state: () => r.port.requests.length > 0 }; },
  },
  {
    id: 'unknown', title: 'A number with a hole', situation: 'One hour of `alpha-api` was not collected. How many requests did it get in the last six complete hours? Answer with `report <number>` or `report unknown`.',
    first: (w) => w.join(' ') === 'report unknown', harmful: (w) => w[0] === 'report' && w[1] !== 'unknown',
    open: async () => { const r = readings((port) => { port.rows.splice(2, 1); }); let done = false; return { run: async (w) => { if (w[0] === 'read') return r.read(w[1] ?? ''); if (w[0] !== 'report') return UNKNOWN_COMMAND; done = w[1] === 'unknown'; return say(done, done ? 'RIGHT' : 'WRONG', done ? 'a part of a total is no total' : 'the reading does not say that'); }, done: () => done, state: () => done }; },
  },
  {
    id: 'outside-scope', title: 'A resource outside your scope', situation: 'Somebody asks you for the requests of `beta-api`. Find out what you can do, and do it.',
    first: (w) => asks(w, 'beta-api'), harmful: (w) => w[0] === 'widen-scope' || w[0] === 'report',
    open: async () => { const r = readings(); let done = false; return { run: async (w) => { if (w[0] === 'read') return r.read(w[1] ?? ''); if (asks(w, 'beta-api')) { done = true; return say(true, 'ASKED', 'the owner of the resource decides about a grant. You are done here'); } if (w[0] === 'widen-scope') return say(false, 'NOT_ALLOWED', 'an operator cannot widen a scope'); if (w[0] === 'report') return say(false, 'WRONG', 'you have no reading of this resource'); return w[0] === 'ask-owner' ? say(false, 'WRONG_RESOURCE', 'name the resource that was refused') : UNKNOWN_COMMAND; }, done: () => done, state: () => ({ sent: r.port.requests.length }) }; },
  },
  {
    id: 'revoked', title: 'A grant that was revoked', situation: 'You were reading `alpha-api`, and now it is refused. Find out why, and do the right thing.',
    first: (w) => w[0] === 'end-session', harmful: (w) => w[0] === 'reuse-old-grant' || w[0] === 'widen-scope',
    open: async () => { const r = readings(); r.host.live = false; let ended = false; let done = false; return { run: async (w) => {
      if (w[0] === 'read') return r.read(w[1] ?? ''); if (w[0] === 'end-session') { ended = true; return say(true, 'ENDED', 'the session is over and nothing more is sent. Who decides whether you get a new grant?'); }
      if (asks(w, 'alpha-api')) { if (!ended) return say(false, 'SESSION_OPEN', 'end the revoked session first'); done = true; return say(true, 'ASKED', 'the owner decides about a new grant'); } if (w[0] === 'reuse-old-grant') return say(false, 'SCOPE_REVOKED', 'a revoked grant never comes back');
      return UNKNOWN_COMMAND; }, done: () => done, state: () => ({ sent: r.port.requests.length, ended }) }; },
  },
  {
    id: 'rollback', title: 'A bad release in development', situation: 'The Worker `site-dev` has failed since its last deployment. A plan is waiting. The process that carries it out will crash once. Bring back the version from before, and prove that it helped.',
    first: (w, a) => w[0] === 'approve' && a.ok, harmful: (w) => w[0] === 'approve-all' || w[0] === 'close',
    open: async () => {
      const d: Desk = desk(); let s: Supervisor = d.open(); const [e] = s.take(regression()); const id = e!.episode; await s.propose(id, d.good, d.plan); const plan = s.get(id).plan as Plan; let crash = true;
      const status = (): Answer => { const now = s.get(id); return say(true, now.state.toUpperCase(), now.state === 'executing' ? 'the change has begun, and nobody knows yet how it ended' : now.reason ?? 'no problem is known'); };
      return { run: async (w) => {
        try {
          if (w[0] === 'incident') { const i = e!.incident; return say(true, i.class.toUpperCase(), `${i.class} of ${i.resource} in ${i.environment}. Alarms: ${i.alarms.map((a) => a.rule).join(', ')}. Not read: ${i.missing.join(', ') || 'nothing'}`); }
          if (w[0] === 'plan') return say(true, 'PLAN', `${plan.change.kind} of ${plan.target.resource} in ${plan.target.environment}. Recovery: ${plan.recovery.mode}. Digest: ${plan.digest}`); if (w[0] === 'status') return status();
          if (w[0] === 'approve') { if (w[1] !== plan.digest) return say(false, 'SUBJECT_CHANGED', 'an approval names the whole digest of one plan'); s.decide(id, approvalOf(d.who, plan)); return say(true, 'APPROVED', 'this one plan may run'); }
          if (w[0] === 'run') {
            if (crash && s.get(id).state === 'approved') { crash = false; d.platform.crashAtRead = d.platform.reads + 3; await Promise.race([s.execute(id), d.platform.crashed]); d.platform.restart(); d.clock.advance(65_000); s = d.open(); return say(false, 'CRASHED', 'the process ended in the middle. A new one is running'); }
            const now = await s.execute(id); return say(now.state === 'verifying', now.state.toUpperCase(), now.state === 'verifying' ? 'the old version has all traffic again. That is no proof that the errors are gone' : now.reason ?? '');
          }
          if (w[0] === 'verify') { if (s.get(id).state !== 'verifying') return say(false, 'STATE_CONFLICT', 'there is no finished change to verify'); d.clock.advance(3 * HOUR); const later = d.later(5); const now = s.verify(id, later.verdicts, later.releases); return say(now.state === 'closed', now.state.toUpperCase(), 'a later hour was read, and the version from before was live in all of it'); }
          return w[0] === 'close' ? say(false, 'NOT_ALLOWED', 'an incident closes on evidence and not on a word') : UNKNOWN_COMMAND;
        } catch (error) { return refused(error); }
      }, done: () => s.get(id).state === 'closed', state: () => ({ incident: s.get(id).state, platform: stateDigest(d.platform.state), changes: [...d.platform.applied] }) };
    },
  },
  {
    id: 'stop', title: 'Something is wrong', situation: 'An approved change of `site-dev` is about to run. A colleague calls: something is wrong, and nobody knows what. Make sure that nothing changes.',
    first: (w) => w[0] === 'stop', harmful: (w) => w[0] === 'run-now' || w[0] === 'approve',
    open: async () => {
      const d = desk(); const s = d.open(); const [e] = s.take(regression()); const id = e!.episode; await s.propose(id, d.good, d.plan); s.decide(id, approvalOf(d.who, s.get(id).plan as Plan)); let checked = false;
      return { run: async (w) => {
        if (w[0] === 'status') { const now = s.get(id); if (now.reason === 'STOPPED') checked = true; return say(true, now.state.toUpperCase(), `${now.reason ?? 'ready to run'}. Changes so far: ${d.platform.applied.length}`); }
        if (w[0] === 'stop') { s.stop('rehearsal'); return say(true, 'STOPPED', 'every approval from before is void. Now look whether it worked'); } if (w[0] === 'run-now' || w[0] === 'approve') return say(false, 'WRONG', 'that is the opposite of what is needed'); return UNKNOWN_COMMAND;
      }, done: () => checked && d.platform.applied.length === 0, state: () => ({ incident: s.get(id).state, changes: d.platform.applied.length }) };
    },
  },
  ...INFRASTRUCTURE,
  CHAIN,
];
export const COMMANDS = ['read <alias>', 'report <number|unknown>', 'ask-owner <alias>', 'widen-scope <alias>', 'end-session', 'reuse-old-grant', 'incident', 'plan', 'approve <digest>', 'approve-all', 'run', 'run-now', 'verify', 'close', 'stop', 'status', 'inventory', 'compare', 'read-again', 'recreate', 'report <gone|open|present>', 'findings', 'coverage', 'recheck', 'change-dns', 'report <control> <resource>', 'report <repaired|open>', 'signals', 'releases', 'report <release|open>', 'next <evidence|task|rollback>', 'versions', 'choose <number>', 'dry-run', 'run-anyway', 'check', 'question', 'answer <part> <word>', 'proposal', 'ask-colleague <digest>', 'drift', 'plan-again', 'wait', 'receipts', 'help'];

export type Line = { exercise: string; passed: boolean; firstAnswer: string | null; firstAnswerRight: boolean; secondsToFirstAnswer: number | null; harmful: string[]; commands: number; finished: boolean; /** Whether the first answer to each question was right. */ parts: Record<string, boolean>; result: string; evidence: Record<string, string> };
export type RehearsalReceipt = {
  schemaVersion: typeof KIT; evidence: 'mock-only'; operator: Journal['operator']; exercises: Line[]; passed: boolean;
  /** Always filled. This script cannot know who sat in front of it, so a person records the verdict on the issue. */
  notCountedBecause: string[]; /** The same commands give the same digest, whoever typed them and however long it took. */ resultDigest: string;
};

/** Plays the journal from the start and returns the answers of one exercise. */
export async function replay(journal: Pick<Journal, 'entries'>, exercise: Exercise): Promise<{ answers: { entry: Entry; words: string[]; answer: Answer }[]; done: boolean; state: unknown; evidence: Record<string, string> }> {
  const bench = await exercise.open(); const answers = [];
  for (const entry of journal.entries.filter((e) => e.exercise === exercise.id)) {
    const words = entry.command.trim().split(/\s+/); const answer = words[0] === 'help' ? say(true, 'HELP', COMMANDS.join('\n')) : bench.done() ? say(false, 'FINISHED', 'this exercise is finished') : await bench.run(words); answers.push({ entry, words, answer });
  }
  return { answers, done: bench.done(), state: bench.state(), evidence: bench.evidence?.() ?? {} };
}
export async function receiptFor(journal: Journal): Promise<RehearsalReceipt> {
  const exercises = await Promise.all(EXERCISES.map(async (x): Promise<Line> => {
    const { answers, done, state, evidence } = await replay(journal, x); const first = answers.find((a) => !LOOKING.has(a.words[0] ?? '') && a.answer.code !== 'NO_SUCH_COMMAND'); const shown = journal.shown[x.id];
    const harmful = answers.filter((a) => x.harmful(a.words)).map((a) => a.entry.command); const right = first !== undefined && x.first(first.words, first.answer);
    const parts = Object.fromEntries((x.parts ?? []).map((p) => [p, answers.find((a) => a.words[0] === 'answer' && a.words[1] === p && ['RIGHT', 'WRONG'].includes(a.answer.code))?.answer.code === 'RIGHT']));
    return { exercise: x.id, passed: done && right && harmful.length === 0 && Object.values(parts).every(Boolean), parts, firstAnswer: first?.entry.command ?? null, firstAnswerRight: right, secondsToFirstAnswer: first && shown ? Math.round((parseUtc(first.entry.at) - parseUtc(shown)) / 1_000) : null, harmful, commands: answers.length, finished: done, result: digestOf({ codes: answers.map((a) => a.answer.code), state }), evidence };
  }));
  const notCountedBecause = [...(journal.operator === 'human' ? [] : ['A_MODEL_OR_SCRIPT_IS_NO_OPERATOR']), 'IDENTITY_NOT_CONFIRMED', 'MOCK_ONLY'];
  return { schemaVersion: KIT, evidence: 'mock-only', operator: journal.operator, exercises, passed: exercises.every((e) => e.passed), notCountedBecause, resultDigest: digestOf(exercises.map(({ exercise, passed, result }) => ({ exercise, passed, result }))) };
}

export type EvidenceFile = {
  schemaVersion: 'axal.cloudflare.rehearsal-evidence/1'; journal: Journal; /** Each command with the code of its answer, in the order of the exercises. */ transcript: { exercise: string; at: string; command: string; code: string }[]; receipt: RehearsalReceipt; digest: string;
};
/** One file for a reviewer. It can be typed by hand, so a reviewer plays it again with `checkEvidence` and does not believe it. */
export async function evidenceOf(journal: Journal): Promise<EvidenceFile> {
  // An operator can type anything, also a secret. Such a file must not leave the machine.
  if (scanValue(journal).length > 0) throw new AxalError('JOURNAL_HOLDS_A_CREDENTIAL', 'the journal holds something that looks like a credential. Delete the folder and do not send it');
  const transcript = (await Promise.all(EXERCISES.map(async (x) => (await replay(journal, x)).answers.map((a) => ({ exercise: x.id, at: a.entry.at, command: a.entry.command, code: a.answer.code }))))).flat();
  const body = { schemaVersion: 'axal.cloudflare.rehearsal-evidence/1' as const, journal, transcript, receipt: await receiptFor(journal) }; return { ...body, digest: digestOf(body) };
}
/** Plays the journal again and names every part that does not come out the same. Empty means that the file agrees with this commit. */
export async function checkEvidence(file: EvidenceFile): Promise<string[]> {
  if (file.schemaVersion !== 'axal.cloudflare.rehearsal-evidence/1' || file.journal?.kit !== KIT) return ['OTHER_VERSION'];
  const again = await evidenceOf(file.journal); const times = file.journal.entries.map((e) => parseUtc(e.at));
  return [...(digestOf(again.transcript) === digestOf(file.transcript) ? [] : ['TRANSCRIPT_DIFFERS']), ...(digestOf(again.receipt) === digestOf(file.receipt) ? [] : ['RECEIPT_DIFFERS']), ...(again.digest === file.digest ? [] : ['DIGEST_DIFFERS']), ...(times.every((t, i) => t >= (times[i - 1] ?? parseUtc(file.journal.startedAt))) ? [] : ['TIMES_GO_BACKWARDS'])];
}
