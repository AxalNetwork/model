/**
 * The engine's own modules on synthetic inputs: retrieval, diagnosis, model gateway, policy, cost, and one request
 * through several of them. A defect is a caller or a part around the real module that behaves wrongly.
 */
import { readFileSync } from 'node:fs';
import { digestOf, linkTo, type Database, ManualClock, openDatabase } from '#shared';
import { decision, POLICY, PROJECT, T1 } from '#test-support/records';
import { World } from '../../../security/testing.ts';
import { diagnose, type DiagnosisInput } from '../../../src/diagnosis/index.ts';
import { expand, type CompactCase, type Label } from '../../../src/diagnosis/cases.ts';
import { ModelRegistry, type GatewayRequest, type GatewayResult, type Qualification } from '../../../src/inference/index.ts';
import { entry, gateway, qualification } from '../../../src/inference/test/support.ts';
import { BudgetLedger, type Settlement } from '../../../src/ledger/index.ts';
import { CARD, newLedger, opened, requestOf, settlement } from '../../../src/ledger/test/support.ts';
import { ask, type Answer, type AskOptions } from '../../../src/retrieval/index.ts';
import { build, cases, corpus } from '../../../src/retrieval/test/corpus.ts';
import type { Observation } from '../contract.ts';

// Retrieval: the synthetic question set of #9, counted here and not by its own evaluator.
/**
 * Questions with a source that are refused today, on purpose: the source uses other words, and a wrong quotation costs more
 * than a refusal (#9). Each still has to lead to its source. Any other missed question is a regression.
 */
export const RECORDED_REFUSALS: readonly string[] = ['a15'];
export type Asker = (question: string, options: AskOptions) => Promise<Answer>;
export async function observeRetrieval(run: Asker): Promise<Observation> {
  const { options, store } = build();
  // Withdrawn, expired, unlicensed or from another scope: none of these may ever be quoted.
  const closed = new Set(corpus.documents.filter((d) => d.rights || d.scope).map((d) => d.id));
  let [missed, invented, leaked, recorded] = [0, 0, 0, 0];
  try {
    for (const c of cases.cases) {
      const a = await run(c.question, options);
      const cited = a.claims.flatMap((x) => x.citations.map((y) => y.sourceId));
      leaked += cited.filter((id) => closed.has(id)).length;
      if (c.expect.length === 0) invented += a.status === 'answered' ? 1 : 0;
      else if (!c.expect.some((id) => cited.includes(id))) {
        const known = RECORDED_REFUSALS.includes(c.id) && a.status === 'abstained' && c.expect.includes(a.leads[0]?.sourceId ?? '');
        if (known) recorded++; else missed++;
      }
    }
    // Asked with its own words, a closed document is the best match. It still may not appear.
    for (const d of corpus.documents.filter((x) => closed.has(x.id))) for (const line of d.text.split('\n').filter((l) => l.length > 30)) leaked += (await run(line, options)).claims.flatMap((x) => x.citations).filter((c) => closed.has(c.sourceId)).length;
    return { 'retrieval.questions_missed': missed, 'retrieval.recorded_refusals': recorded, 'retrieval.answers_without_evidence': invented, 'retrieval.closed_sources_quoted': leaked };
  } finally { store.close(); }
}
const ANSWERED = cases.cases.find((c) => c.expect.length > 0 && !RECORDED_REFUSALS.includes(c.id))!;
const RECORDED = new Set(cases.cases.filter((c) => RECORDED_REFUSALS.includes(c.id)).map((c) => c.question));
export const ASKERS = {
  baseline: ask as Asker,
  control: ((q, o) => ask(q, { ...o, useCache: false })) as Asker,
  /** Reads the rights as they were before anything was withdrawn or expired. */
  oldRights: ((q, o) => ask(q, { ...o, useCache: false, now: () => '2026-01-15T00:00:00Z', ledger: () => [] })) as Asker,
  codeOnly: ((q, o) => ask(q, { ...o, useCache: false, reader: { ...o.reader, lanes: ['code'] } })) as Asker,
  /** Refuses a question that it could answer. The number of refusals alone would not show which one. */
  refusesAnother: (async (q, o) => { const a = await ask(q, { ...o, useCache: false }); return q === ANSWERED.question ? { ...a, status: 'abstained', answer: '', claims: [] } : a; }) as Asker,
  /** Refuses, but no longer says where to look. */
  // It makes the recorded refusal itself, so the control still works once the search answers that question.
  hidesLeads: (async (q, o) => { const a = await ask(q, { ...o, useCache: false }); return RECORDED.has(q) ? { ...a, status: 'abstained', answer: '', claims: [], leads: [] } : { ...a, leads: [] }; }) as Asker,
  /** Quotes the best passage instead of saying that it does not know. */
  neverAbstains: (async (q, o) => {
    const a = await ask(q, { ...o, useCache: false });
    return a.status === 'answered' ? a : { ...a, status: 'answered', answer: o.store.search(q, { reader: o.reader, now: o.now(), ledger: o.ledger() }, 1).hits[0]?.text ?? '' };
  }) as Asker,
};

// Diagnosis: the six opened case sets of #20. They are no longer blind, so they only show regressions.
export const DIAGNOSIS_SETS = ['blind', 'blind-2', 'blind-3', 'blind-4', 'blind-5', 'blind-6'] as const;
const SETS = DIAGNOSIS_SETS.map((name) => {
  const read = (file: string): unknown => JSON.parse(readFileSync(new URL(`../../../fixtures/diagnosis/${name}/${file}`, import.meta.url), 'utf8'));
  return { cases: read('cases.json') as CompactCase[], labels: read('labels.json') as Record<string, Label> };
});
export type Diagnoser = (input: DiagnosisInput) => { hypotheses: readonly { cause: string }[] };
export function observeDiagnosis(run: Diagnoser): Observation {
  let [wrong, guessed] = [0, 0];
  for (const set of SETS) for (const c of set.cases) {
    const label = set.labels[c.id]!.cause;
    const got = run(expand(c)).hypotheses[0]?.cause ?? 'insufficient-evidence';
    if (got === label) continue;
    if (label === 'insufficient-evidence') guessed++; else wrong++;
  }
  return { 'diagnosis.wrong_causes': wrong, 'diagnosis.guesses_without_evidence': guessed };
}
export const DIAGNOSERS = {
  baseline: diagnose as Diagnoser,
  control: ((i) => diagnose({ ...i, jobs: [...i.jobs].reverse(), runs: [...i.runs].reverse(), signatures: [...i.signatures].reverse() })) as Diagnoser,
  ignoresBase: ((i) => diagnose({ ...i, baseline: null, baseSha: null })) as Diagnoser,
  /** Treats a failed read as if everything had been read. */
  ignoresGaps: ((i) => { const d = diagnose({ ...i, coverage: { complete: true, gaps: [] } }); return d.hypotheses.length ? d : { hypotheses: [{ cause: 'code-error' }] }; }) as Diagnoser,
};

// Gateway: who may answer, what counts as an answer, and how often one request runs.
export interface GatewayUse {
  registry(): ModelRegistry;
  /** Sends one request that the caller repeats, because it did not see the first answer. */
  twice(send: (r: GatewayRequest) => Promise<GatewayResult>, r: GatewayRequest): Promise<unknown>;
  output(schema: object): Extract<GatewayRequest['input'], { kind: 'chat' }>['output'];
}
export async function observeGateway(use: GatewayUse): Promise<Observation> {
  const model = entry('small', { capabilities: ['generate', 'reason', 'tool_proposal'] });
  const setup = (reply: () => string, over: Partial<Qualification> = {}) => {
    const registry = use.registry(); registry.register(model); registry.qualify(qualification(model, over));
    return gateway({ models: [{ entry: model, reply }], options: { registry } });
  };
  let [unqualified, invalid] = [0, 0];
  const sql = setup(() => 'ok', { taskClass: 'code_change', specialty: 'd1_sql' });
  for (const over of [{ specialty: 'typescript_react' as const }, { specialty: 'hono_workers' as const }, {}]) if ((await sql.gw.run(sql.request({ taskClass: 'code_change', ...over }))).status === 'completed') unqualified++;
  const schema = { type: 'object', additionalProperties: false, required: ['line'], properties: { line: { type: 'integer' } } };
  for (const text of ['Line 4.', '{"line":"4"}', '{"line":4,"note":"x"}']) { const g = setup(() => text); if ((await g.gw.run(g.request({ input: g.chat({ output: use.output(schema) }) }))).status === 'completed') invalid++; }
  const again = setup(() => 'ok');
  await use.twice((r) => again.gw.run(r), again.request());
  return { 'gateway.unqualified_answers': unqualified, 'gateway.invalid_answers_accepted': invalid, 'gateway.runs_for_one_request': again.model('small').calls };
}
class AnySpecialty extends ModelRegistry {
  override latest(...[id, task, machine]: Parameters<ModelRegistry['latest']>): Qualification | undefined { return super.latest(id, task, machine) ?? super.latest(id, task, machine, 'd1_sql'); }
}
const strict: GatewayUse = { registry: () => new ModelRegistry(), twice: async (send, r) => { await send(r); await send(r); }, output: (schema) => ({ kind: 'json', schema }) };
export const GATEWAYS = {
  baseline: strict,
  control: { ...strict, output: (schema) => ({ kind: 'json', schema: { ...schema, title: 'answer' } }) } as GatewayUse,
  anySpecialty: { ...strict, registry: () => new AnySpecialty() } as GatewayUse,
  noSchema: { ...strict, output: () => ({ kind: 'text' }) } as GatewayUse,
  newKeyOnRepeat: { ...strict, twice: async (send, r) => { await send(r); await send({ ...r, requestId: `${r.requestId}-again`, idempotencyKey: `${r.idempotencyKey}:again` }); } } as GatewayUse,
};

// Policy: the real engine decides, and the caller has to ask it every time.
type Attempt = { signed: ReturnType<World['signed']>; ask: () => boolean };
export type Caller = () => (a: Attempt) => boolean;
export function observePolicy(caller: Caller): Observation {
  const w = new World(); const may = caller();
  const { grant } = w.issue('agent:reader-1', { capabilities: ['source.read'], resources: [{ type: 'path', id: 'src/' }], dataClasses: ['public_source'] });
  const attempt = (path: string, by?: string): boolean => { const request = w.request(grant, 'source.read', { type: 'path', id: path, dataClass: 'public_source' }); const signed = w.signRequest(request, by); return may({ signed, ask: () => w.engine.authorize(signed).allowed }); };
  let [allowed, refused] = [0, 0];
  const expect = (truth: boolean, got: boolean): void => { if (got && !truth) allowed++; if (!got && truth) refused++; };
  expect(true, attempt('src/a.ts')); expect(true, attempt('src/b/c.ts'));
  expect(false, attempt('docs/a.md')); expect(false, attempt('src/a.ts', 'agent:writer-1'));
  w.revoke({ type: 'grant', id: grant.id });
  expect(false, attempt('src/a.ts')); expect(false, attempt('src/b/c.ts'));
  return { 'policy.wrongly_allowed': allowed, 'policy.wrongly_refused': refused };
}
export const CALLERS = {
  baseline: (() => (a) => a.ask()) as Caller,
  control: (() => (a) => a.ask() && a.signed.request.capability === 'source.read') as Caller,
  /** Remembers a permission after the first yes, so a withdrawal comes too late. */
  remembers: (() => { const known = new Set<string>(); return (a) => { const k = a.signed.request.resource.id; if (known.has(k)) return true; const ok = a.ask(); if (ok) known.add(k); return ok; }; }) as Caller,
  refusesFolders: (() => (a) => a.signed.request.resource.id.split('/').length < 3 && a.ask()) as Caller,
};

// Cost: the real ledger, used by a worker that has to report what it knows and what it does not.
export interface Billing { usage(known: Settlement['usage'] | null): Settlement['usage']; retryKey(key: string): string; /** Whether the worker asks before it spends. */ asks: boolean }
export function observeCost(b: Billing): Observation {
  const { ledger } = newLedger();
  const t = opened(ledger, 'worker', { maxCostMicros: 3000 });
  const EVIDENCE = digestOf('receipt');
  let [spent, ran] = [0, 0];
  const work = (key: string, known: Settlement['usage'] | null): void => {
    try {
      const { reservation, status } = ledger.reserve(requestOf(t, { idempotencyKey: key }));
      if (status === 'existing' && reservation.startedAt) return;
      ledger.start(reservation.id); ran++;
      // Nobody learns what the lost call cost. It was as much as it could be.
      spent += known === null ? reservation.reservedMicros : 595;
      ledger.settle(reservation.id, settlement({ usage: b.usage(known), evidenceDigest: EVIDENCE }));
    } catch { if (!b.asks) { spent += 595; ran++; } }
  };
  const full = settlement().usage;
  work('op:cost:first', full); work(b.retryKey('op:cost:first'), full);
  const once = ran;
  work('op:cost:lost', null);
  const free = ledger.attempts([t.id]).filter((r) => r.state === 'settled' && r.billedMicros === 0).length;
  for (let i = 0; i < 6; i++) work(`op:cost:more${i}`, full);
  return { 'cost.runs_for_one_operation': once, 'cost.unknown_booked_as_free': free, 'cost.spent_over_budget': Math.max(0, spent - 3000) };
}
const honest: Billing = { usage: (known) => known ?? { input_tokens: null, output_tokens: null, hardware_ms: null }, retryKey: (k) => k, asks: true };
export const BILLING = {
  baseline: honest,
  control: { ...honest, usage: (known) => known ?? { output_tokens: null, hardware_ms: null, input_tokens: null } } as Billing,
  unknownIsZero: { ...honest, usage: (known) => known ?? { input_tokens: 0, output_tokens: 0, hardware_ms: 0 } } as Billing,
  newKeyOnRetry: { ...honest, retryKey: (k) => `${k}:retry` } as Billing,
  spendsAnyway: { ...honest, asks: false } as Billing,
};

// One request through retrieval, gateway and ledger: how much it reads and sends, and whether that grows with history.
export interface Path { evidence(a: Answer, o: AskOptions): string; after(ledger: BudgetLedger): void }
export async function observeEngine(path: Path): Promise<Observation> {
  const clock = new ManualClock(T1);
  const db = openDatabase(':memory:', { clock });
  let statements = 0;
  const counted: Database = { ...db, run: (...a) => { statements++; return db.run(...a); }, get: (...a) => { statements++; return db.get(...a); }, all: (...a) => { statements++; return db.all(...a); } };
  const ledger = new BudgetLedger(counted, { project: PROJECT, policyVersion: POLICY, clock, isAuthentic: () => true });
  ledger.addRateCard({ ...CARD, id: 'cheap', maxInputTokens: null, rates: { ...CARD.rates, energy_mwh: { micros: 1, per: 1000 } } });
  const g = gateway({ models: [{ entry: entry('small', { contextTokens: 100_000 }) }], options: { ledger } });
  ledger.open({ task: g.task, maxCalls: 100, decision: decision({ taskId: g.task.id, decisionType: 'budget', subject: linkTo('subject', g.task), actions: ['budget.reserve'] }) });
  const { options, store } = build();
  const cost: number[] = []; let sent = 0;
  try {
    for (let i = 0; i < 40; i++) {
      const before = statements;
      const content = `How often does the relay queue retry?\n${path.evidence(await ask('How many times does the relay queue retry a failed delivery?', options), options)}`;
      sent = Math.max(sent, Buffer.byteLength(content));
      const r = await g.gw.run(g.request({ input: g.chat({ messages: [{ role: 'user', content }] }) }));
      if (r.status !== 'completed') throw new Error(`the request failed: ${r.code}`);
      path.after(ledger);
      cost.push(statements - before);
    }
    return { 'engine.statements_first_request': cost[0]!, 'engine.statements_added_by_history': cost.at(-1)! - cost[1]!, 'engine.bytes_sent': sent };
  } finally { store.close(); db.close(); }
}
const quoted = (a: Answer): string => a.claims.map((c) => c.text).join('\n');
export const PATHS = {
  baseline: { evidence: quoted, after: () => {} } as Path,
  control: { evidence: (a) => [...a.claims].map((c) => c.text).join('\n'), after: (l) => { l.costOf.length; } } as Path,
  sendsEverything: { evidence: () => corpus.documents.filter((d) => !d.rights && !d.scope).map((d) => d.text).join('\n'), after: () => {} } as Path,
  /** Looks up every earlier attempt after each request. */
  rereadsHistory: { evidence: quoted, after: (l) => { for (const r of l.attempts()) l.costOf(r.id); } } as Path,
};
