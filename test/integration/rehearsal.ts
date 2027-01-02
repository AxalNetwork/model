/**
 * One question from an invented product to a checked answer and a receipt, over the real parts (#141): snapshot and graph, reviewed
 * research, rights, evidence selection, policy, model admission, gateway, ledger and the check of citations. Only the model is a script,
 * and every key, person, measurement and decision is invented. Nothing outside this folder may import it.
 *
 *   node test/integration/rehearsal.ts [--json]
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveId, digestOf, ManualClock, openDatabase, seal, sha256, type Database, type Sha256Digest, type SourceRef } from '#shared';
import { task } from '#test-support/records';
import { classify, POLICY, PROJECT, TASK_ID, World } from '../../security/testing.ts';
import type { CapabilityGrant } from '../../security/index.ts';
import { HostMemory, InferenceGateway, policyAuthorizer, storeEvidence, type ChatRequest, type GatewayRequest, type GatewayResult, type ModelAdapter, type ModelEntry } from '../../src/inference/index.ts';
import { card } from '../../src/inference/test/support.ts';
import { appendRevocation, describeLocator, ingest, runIntake, type LedgerEntry, type RightsDecision } from '../../src/intake/index.ts';
import { BudgetLedger, budgetPort } from '../../src/ledger/index.ts';
import { Abstain, askStudio, createExample, Host, readConfig, type QuestionAnswer } from '../../src/operations/ask/index.ts';
import type { ModelAdmission } from '../../src/operations/index.ts';
import { selectContext, type Contradiction, type EvidenceGroup, type SelectionCandidate } from '../../src/planner/index.ts';
import { PROFILES } from '../../src/planner/testing.ts';
import { checkAnswer, conflictBetween, EvidenceStore, find, looksLikeInstruction, sourceFromIngest, type Citation, type Claim, type Filter, type Hit } from '../../src/retrieval/index.ts';
import { traceWorkflow, type WorkflowTrace } from '../../src/workflows/map/index.ts';
import { AdmissionWorld, localEntry, TIER } from './admission-world.ts';
import { allow, AS_OF, config as intakeConfig, keyOf, observe, PURPOSE, tabsOf } from '../../src/intake/test/synthetic.ts';

export const START = '2026-12-24T12:00:00.000Z';
export const REQUEST = 'GET /api/deals/1/status';
export const QUESTIONS = {
  answered: `Who may read the deal status with ${REQUEST}, and how many sponsors must confirm a deal before release?`,
  partial: `Who may read the deal status with ${REQUEST}, and how long is a released deal kept?`,
  refused: 'Is the deal status route deployed right now?',
  conflict: 'What is the pitch deck upload limit for every venture?',
  sponsors: 'How many sponsors must confirm a deal before release?',
  nothing: 'What colour is the harbour lighthouse painted?',
} as const;

const DEALS = `import { Hono } from 'hono';
import { requireAuth } from '../auth.ts';

const deals = new Hono();
/** Only a sponsor of the deal may read its status. */
deals.get('/:deal/status', async (c) => {
  const user = await requireAuth(c);
  const dealId = Number(c.req.param('deal'));
  const sponsor = await c.env.DB.prepare('SELECT 1 AS yes FROM deal_sponsors WHERE project_id = ? AND user_id = ?').bind(dealId, user.user_id).first();
  if (!sponsor) return c.json({ code: 'sponsor_required' }, 403);
  const deal = await c.env.DB.prepare('SELECT status FROM deals WHERE id = ?').bind(dealId).first();
  return c.json({ status: deal.status });
});
export default deals;
`;
/** What the example product gets on top: a page that calls the route, the route, its tables, and no other text about sponsors. */
export const FILES: Record<string, string> = {
  'cloudflare-worker/src/routes/deals.ts': DEALS,
  'cloudflare-worker/src/index.ts': "import { Hono } from 'hono';\nimport deals from './routes/deals.ts';\nimport ventures from './routes/ventures.ts';\nimport { AUTH_ERROR_STATUSES } from './util/authErrors.ts';\n\nconst app = new Hono();\napp.route('/api/deals', deals);\napp.route('/api/ventures', ventures);\napp.onError((error, c) => c.json({ code: error.message }, AUTH_ERROR_STATUSES[error.message] ?? 500));\nexport default app;\n",
  'cloudflare-worker/sql/migrations/002_deals.sql': 'CREATE TABLE deals (id INTEGER PRIMARY KEY, status TEXT NOT NULL);\nCREATE TABLE deal_sponsors (project_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY (project_id, user_id));\n',
  'cloudflare-worker/test/deals.test.ts': "import app from '../src/index.ts';\nimport deals from '../src/routes/deals.ts';\n\ntest('a stranger is refused', async () => {\n  expect((await app.request('/api/deals/1/status')).status).toBe(401);\n  expect(deals).toBeDefined();\n});\n",
  'frontend/src/dealApi.js': "export const getStatus = (deal) => fetch(`/api/deals/${deal}/status`);\n",
  'frontend/src/pages/DealPage.jsx': "import { getStatus } from '../dealApi.js';\nexport default function DealPage({ id }) {\n  return <button onClick={() => getStatus(id)}>Refresh status</button>;\n}\n",
};
export const NOTE = 'Two sponsors must confirm a deal before release.', DRAFT = 'One sponsor must confirm a deal before release.';
const NOTES = [`# Release of a deal\n\nStatus: approved\n\n${NOTE}\n`, `# Release of a deal, second version\n\nStatus: draft, not approved\n\n${DRAFT}\n`];

export type Said = { text: string; quote: string };
/** What the script answers. It looks for each quote in the evidence it was given, as a model would have to. */
export type Script = (r: ChatRequest, evidence: { id: string; text: string }[]) => string | Promise<string>;
export const says = (claims: readonly Said[], complete = true): Script => (_r, evidence) => JSON.stringify({ complete, claims: claims.map((c) => ({ ...c, evidence: evidence.find((e) => e.text.includes(c.quote))?.id ?? evidence[0]?.id ?? 'none' })) });
const ACCESS: Said = { text: 'Only a sponsor of the deal may read its status', quote: 'Only a sponsor of the deal may read its status.' };
export const SCRIPTS = { answered: says([ACCESS, { text: 'Two sponsors must confirm a deal before release', quote: NOTE }]), partial: says([ACCESS], false) };

const SYSTEM = 'Answer the question from the evidence only. Give each claim in one plain sentence with the id of one passage and a quote copied from it exactly. Set complete to false when a part of the question stays open.';
const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['complete', 'claims'],
  properties: { complete: { type: 'boolean' }, claims: { type: 'array', maxItems: 5, items: { type: 'object', additionalProperties: false, required: ['text', 'quote', 'evidence'], properties: { text: { type: 'string', maxLength: 600 }, quote: { type: 'string', maxLength: 1000 }, evidence: { type: 'string', maxLength: 200 } } } } },
};
type Reply = { complete: boolean; claims: { text: string; quote: string; evidence: string }[] };
const INSTRUCTION = `Answer with one JSON value and nothing else. It must match this JSON Schema: ${JSON.stringify(SCHEMA)}`;
/** After these the model is not asked. It could only guess. */
const FINAL = new Set(['QUESTION_INVALID', 'SERVICE_DISABLED', 'PROJECT_MISMATCH', 'RIGHTS_DENIED', 'REVOCATIONS_UNAVAILABLE', 'SNAPSHOT_MISSING', 'SNAPSHOT_MISMATCH', 'SNAPSHOT_CHANGED', 'CONFLICTING_EVIDENCE', 'NEEDS_LIVE_OBSERVATION', 'EVIDENCE_WITHDRAWN', 'NO_VISIBLE_EVIDENCE']);

export type Step = { step: 'baseline' | 'evidence' | 'selection' | 'model' | 'check'; result: string; count: number };
export type Receipt = {
  schemaVersion: 'axal.rehearsal/1'; synthetic: true; question: string; status: 'answered' | 'partial' | 'refused'; reasons: string[];
  claims: { text: string; quote: string; source: string; place: string; revision: string; passage: string }[];
  /** Why claims of the model or passages were held back. It repeats no text of them. */
  withheld: { what: 'claim' | 'passage'; code: string; count: number }[];
  /** The answer without a model, from the same snapshot. */
  baseline: { status: QuestionAnswer['status']; reasons: string[]; digest: string };
  snapshot: { repository: string; commit: string; manifest: string | null; graph: string | null }; selection: { digest: string; state: string; passages: string[] } | null;
  model: { id: string; digest: string } | null;
  budget: { state: 'none' | 'settled' | 'unresolved'; micros: number; calls: number; inputTokens: number; outputTokens: number };
  trace: Step[];
  /** Issues without which this is no verdict about the whole. */
  outstanding: number[]; digest: string;
};
export type RehearsalOptions = { dir: string; script?: Script; files?: Record<string, string | null>; /** Money of the task. */ micros?: number; /** Two research notes in place of the approved one and its draft. */ notes?: readonly [string, string]; /** A runtime in a process of its own, in place of the script. */ model?: { entry: ModelEntry; adapter: ModelAdapter }; /** Time for one answer. */ wallMs?: number };

/** The host of the rehearsal. Everything it holds is in one folder, so `restart` is what a new process would find. */
export class Rehearsal {
  readonly dir: string;
  readonly clock: ManualClock;
  readonly #o: RehearsalOptions;
  db!: Database; world!: World; admission!: AdmissionWorld; models!: ModelAdmission; ledger!: BudgetLedger; gateway!: InferenceGateway;
  script: Script;
  calls = 0;
  /** For tests: what happens between the check of the claims and the answer. */
  checked: () => void | Promise<void> = () => {};
  /** For tests: the runtime has written everything, and the gateway has not decided yet. */
  written: () => void | Promise<void> = () => {};
  #grant!: CapabilityGrant;
  #paid!: Sha256Digest;
  #n = 0;

  private constructor(o: RehearsalOptions, clock: ManualClock) { this.#o = o; this.dir = o.dir; this.clock = clock; this.script = o.script ?? SCRIPTS.answered; }

  static async create(o: RehearsalOptions): Promise<Rehearsal> {
    const clock = new ManualClock(START), r = new Rehearsal(o, clock);
    await createExample(join(o.dir, 'product'), { clock, files: { ...FILES, ...o.files } });
    await r.#addResearch();
    r.#open(null);
    return r;
  }
  /** Drops everything in memory and opens the same folder again. */
  restart(): void { this.db.close(); this.#open(this.admission); }
  close(): void { this.db.close(); }

  get config() { return readConfig(join(this.dir, 'product', 'ask.json')); }
  edit<T>(name: string, change: (value: T) => void): void { const path = join(this.dir, 'product', name), value = JSON.parse(readFileSync(path, 'utf8')) as T; change(value); writeFileSync(path, JSON.stringify(value), { mode: 0o600 }); }
  /** Takes back the right to use one of the two notes. */
  withdraw(note: 0 | 1): void { this.edit<{ revocations: LedgerEntry[] }>('access.json', (a) => { a.revocations = appendRevocation(a.revocations, { sourceKey: this.notes[note]!, uses: 'all', reason: 'withdrawn', actor: 'owner', at: this.world.now() }); }); }
  notes: string[] = [];

  /** Two notes go through intake with a rights decision for each use: one approved, and a later draft that says something else. */
  async #addResearch(): Promise<void> {
    const decisions = [1, 2].flatMap((n) => (['storage', 'indexing', 'retrieval'] as const).map((use): RightsDecision => allow(n, use, { expiresAt: '2027-06-01T00:00:00Z' })));
    const bytes = (this.#o.notes ?? NOTES).map((t) => new Uint8Array(Buffer.from(t)));
    const { manifest } = runIntake(tabsOf([['A-1', 1], ['A-2', 2]], [['A-1', 1], ['A-2', 2]]), intakeConfig({ observations: bytes.map((b, i) => observe(i + 1, { contentDigest: sha256(b) as never })), decisions }));
    const { sources } = await ingest({ manifest, decisions, revocations: () => [], now: () => AS_OF, reader: { read: async (e) => ({ revision: 'r1', trashed: false, mimeType: 'text/markdown', body: bytes.find((b) => sha256(b) === e.contentDigest)! }) } });
    if (sources.length !== 2) throw new Error('the invented notes were not taken in');
    const { index, project } = this.config, store = new EvidenceStore(index);
    try { store.putDecisions(decisions); for (const s of sources) store.putSource(sourceFromIngest(s, project, START), { purpose: PURPOSE, now: START, ledger: [] }); } finally { store.close(); }
    this.notes = [1, 2].map((n) => keyOf(n));
  }

  #open(before: AdmissionWorld | null): void {
    this.db = openDatabase(join(this.dir, 'state.sqlite'), { clock: this.clock });
    this.world = new World({ clock: this.clock, db: this.db, classify: (r) => (r.type === 'model' ? 'internal_engineering' : classify(r)) });
    const entry = this.#o.model?.entry ?? localEntry(), w = this.world;
    this.admission = new AdmissionWorld({ w, entry });
    this.ledger = new BudgetLedger(this.db, { project: PROJECT, policyVersion: POLICY, clock: this.clock, isAuthentic: (d) => w.engine.isAuthentic(d) });
    Object.assign(w.budget, budgetPort(this.ledger));
    if (before) { this.admission.evidence.results.push(...before.evidence.results); this.admission.evidence.reviews.push(...before.evidence.reviews); this.admission.evidence.decisions.push(...before.evidence.decisions); for (const [k, s] of before.signatures) this.admission.signatures.set(k, s); } else {
      this.admission.usePin(); this.admission.complete();
      this.ledger.addRateCard(card('cheap', 1000));
      const paid = task({ id: TASK_ID, taskId: TASK_ID, createdAt: w.now(), budget: { currency: 'USD', maxCostMicros: this.#o.micros ?? 1_000_000, maxInputTokens: 1_000_000, maxOutputTokens: 100_000, maxWallMs: 10_000_000, maxAttempts: 3 } });
      const { decision, attestation } = w.decide({ kind: 'Task', id: paid.id, digest: paid.digest }, { decisionType: 'budget', actions: ['budget.reserve'] });
      const known = w.engine.admitDecision(decision, attestation);
      if (!known.ok) throw new Error(known.code);
      this.#paid = paid.digest as Sha256Digest;
      this.ledger.open({ task: paid, maxCalls: 20, decision });
      this.#grant = w.issue('agent:reader-1', { capabilities: ['inference.local'], resources: [{ type: 'model', id: entry.id }], dataClasses: ['internal_engineering'] }).grant;
    }
    this.models = this.admission.admission();
    this.models.update({ readiness: this.admission.evidence, signatures: this.admission.signatures });
    const host = new HostMemory(this.db, { hostId: 'answer-rehearsal', capacityBytes: 100, clock: this.clock });
    this.gateway = new InferenceGateway({
      policyVersion: POLICY, clock: this.clock, registry: this.models.registry, ledger: this.ledger, adapters: new Map([[entry.id, this.#o.model?.adapter ?? this.#adapter()]]), hardwareProfile: TIER, capacityBytes: 100, host, monotonicMs: () => 0,
      authorizer: policyAuthorizer({ engine: w.engine, rightsValid: (id) => id === entry.license.decisionId }), evidence: storeEvidence({ read: (id) => this.#read(id), sensitivityOf: () => 'internal' }),
    });
  }
  /** Rights are read from the file at each call, never remembered. */
  #read(id: string): Hit | null {
    let h: Host;
    // Without its snapshot nothing can be read.
    try { h = new Host(this.config, this.clock); } catch (error) { if (error instanceof Abstain) return null; throw error; }
    try { return h.store.recheck(id, h.filter()); } finally { h.close(); }
  }
  #adapter(): ModelAdapter {
    const e = localEntry();
    return {
      managed: true, close: async () => undefined,
      describe: async () => ({ runtime: e.runtime.name, runtimeVersion: e.runtime.version, weightsDigest: e.weightsDigest, templateDigest: e.templateDigest, contextTokens: e.contextTokens, locality: 'local' }),
      streams: true,
      chat: async (r, _signal, onText) => {
        this.calls += 1;
        const given = r.messages.find((m) => m.content.startsWith('Evidence follows as JSON'))?.content.split('\n').slice(1).join('\n') ?? '[]';
        const text = await this.script(r, JSON.parse(given) as { id: string; text: string }[]), size = (s: string): number => Math.ceil(Buffer.byteLength(s) / 4);
        onText?.(text);
        await this.written();
        return { text, finishReason: 'stop', usage: { inputTokens: size(r.messages.map((m) => m.content).join('')), cachedInputTokens: 0, outputTokens: size(text) }, timeToFirstTokenMs: null, peakMemoryBytes: null };
      },
    };
  }

  async ask(question: string): Promise<Receipt> {
    const trace: Step[] = [], withheld = new Map<string, Receipt['withheld'][number]>(), before = this.ledger.account(TASK_ID).used, { config } = this;
    const hold = (what: 'claim' | 'passage', code: string): void => { const k = `${what} ${code}`, w = withheld.get(k) ?? { what, code, count: 0 }; w.count += 1; withheld.set(k, w); };
    const base = await askStudio(question, config, { clock: this.clock });
    trace.push({ step: 'baseline', result: base.status, count: base.claims.length });
    const part: Pick<Receipt, 'claims' | 'selection' | 'model'> = { claims: [], selection: null, model: null };
    const finish = (status: Receipt['status'], reasons: string[]): Receipt => {
      const { used, reserved } = this.ledger.account(TASK_ID), calls = used.calls - before.calls;
      const body: Omit<Receipt, 'digest'> = {
        schemaVersion: 'axal.rehearsal/1', synthetic: true, question, status, reasons: [...new Set(reasons)].sort(), ...part, withheld: [...withheld.values()],
        baseline: { status: base.status, reasons: base.reasons, digest: base.digest }, snapshot: { repository: config.repository, commit: config.commit, manifest: base.snapshot?.manifestDigest ?? null, graph: base.snapshot?.graphDigest ?? null },
        budget: { state: reserved.costMicros > 0 ? 'unresolved' : calls > 0 ? 'settled' : 'none', micros: used.costMicros - before.costMicros, calls, inputTokens: used.inputTokens - before.inputTokens, outputTokens: used.outputTokens - before.outputTokens }, trace, outstanding: OUTSTANDING.map((o) => o.issue),
      };
      return { ...body, digest: digestOf(body) };
    };
    // Each part is asked alone as well. A part whose sources disagree could hide behind the words of the others.
    const parts = partsOf(question), alone = parts.length > 1 ? await Promise.all(parts.map((p) => askStudio(p, config, { clock: this.clock }))) : [];
    const stop = [base, ...alone].flatMap((x) => x.reasons).filter((r) => FINAL.has(r));
    if (stop.length) return finish('refused', stop);

    const host = new Host(config, this.clock);
    try {
      const f = host.filter(), info = host.graph.info();
      const found = await this.#evidence(host, question, f, hold);
      trace.push({ step: 'evidence', result: 'found', count: found.candidates.length });
      const entry = this.admission.entry, maxOutputTokens = 1024, wallMs = this.#o.wallMs ?? 5000;
      const selection = await selectContext({
        task: task({ project: PROJECT, sourceSha: config.commit, readPaths: ['cloudflare-worker/', 'documentation/', 'frontend/', 'wrangler.toml'], writePaths: [] }), profile: PROFILES.get('repository-architect')!, isRevoked: () => false,
        pins: { commit: config.commit, manifest: host.manifest.digest }, readAt: { commit: info.commit, manifest: info.manifestDigest }, ...found, window: { contextTokens: entry.contextTokens, maxOutputTokens, system: SYSTEM, question, schema: INSTRUCTION },
      });
      trace.push({ step: 'selection', result: selection.state, count: selection.evidenceIds.length });
      for (const o of selection.omitted) hold('passage', o.code);
      part.selection = { digest: selection.digest, state: selection.state, passages: selection.evidenceIds };
      if (selection.state === 'insufficient') return finish('refused', selection.problems);

      this.#n += 1;
      // A new process has to go on with new names, so they come from the ledger.
      const id = `rehearsal-${this.ledger.verify().events}-${this.#n}`, { world: w } = this;
      const micros = this.gateway.quote(entry.id, { inputTokensMax: selection.usage.total, maxOutputTokens, wallMs }) ?? 0;
      const request: GatewayRequest = {
        requestId: id, taskId: TASK_ID, taskDigest: this.#paid, idempotencyKey: `rehearsal:${id}`, attempt: 1, capability: 'reason', taskClass: 'planning', specialty: 'codebase_reasoning', sensitivity: 'internal', riskTier: 'low', minAcceptedPpm: 900_000, wallMs,
        authorization: w.signed(this.#grant, 'inference.local', { type: 'model', id: entry.id, dataClass: 'internal_engineering' }, { cost: { currency: 'USD', micros } }),
        input: { kind: 'chat', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: question }], output: { kind: 'json', schema: SCHEMA }, evidenceIds: selection.evidenceIds, maxEvidenceBytes: selection.maxEvidenceBytes, maxOutputTokens, temperatureMilli: 0, seed: 1 },
      };
      const result = await this.gateway.run(request);
      if (result.status !== 'completed') { trace.push({ step: 'model', result: result.code, count: 0 }); return finish('refused', [`MODEL_${result.code}`]); }
      const reply = (result.output as { value: Reply }).value;
      trace.push({ step: 'model', result: 'completed', count: reply.claims.length });
      part.model = { id: result.modelId, digest: result.modelDigest };

      // The model only proposes. Its words count when a passage that it was given, and that is still open, says the same.
      const claims = reply.claims.flatMap((c): Claim[] => { const hit = selection.evidenceIds.includes(c.evidence) ? this.#read(c.evidence) : null; const at = hit ? cite(hit, c.quote) : null; if (!at) { hold('claim', hit ? 'quote_not_in_source' : selection.evidenceIds.includes(c.evidence) ? 'evidence_withdrawn' : 'no_such_passage'); return []; } return [{ text: c.text, citations: [at] }]; });
      const kept = new Map<string, Citation>(), why = new Map<string, string>();
      let answeredParts = 0, stopped: string | null = null;
      for (const p of parts) {
        const checked = await checkAnswer(p, claims, { store: host.store, reader: f.reader, commit: config.commit, now: () => host.filter().now, ledger: () => host.filter().ledger, graph: host.graph });
        for (const k of checked.kept) kept.set(k.text, k.citations[0]!);
        for (const d of checked.dropped) why.set(d.text, d.reason);
        if (checked.kept.length) answeredParts += 1;
        if (checked.reason === 'conflicting_evidence') stopped = 'CONFLICTING_EVIDENCE';
        if (checked.reason === 'revocation_state_unavailable') stopped = 'REVOCATIONS_UNAVAILABLE';
      }
      await this.checked();
      // An earlier part can outlive its evidence while a later one is checked.
      for (const [text, c] of kept) if (this.#read(c.chunkId)?.digest !== c.chunkDigest) { kept.delete(text); why.set(text, 'evidence_withdrawn'); }
      for (const [text, reason] of why) if (!kept.has(text)) hold('claim', reason);
      trace.push({ step: 'check', result: stopped ?? (kept.size ? 'kept' : 'refused'), count: kept.size });
      if (!host.unchanged()) stopped = 'SNAPSHOT_CHANGED';
      if (stopped) return finish('refused', [stopped]);
      if (!kept.size) return finish('refused', [reply.claims.length ? 'CLAIMS_NOT_SUPPORTED' : 'MODEL_FOUND_NO_ANSWER', ...selection.problems]);
      part.claims = [...kept].map(([text, c]) => ({ text, quote: c.quote, source: c.sourceId, place: describeLocator(c.locator), revision: c.revision, passage: c.chunkDigest }));
      const open = [...selection.problems, ...([...withheld.values()].some((x) => x.what === 'claim') ? ['CLAIMS_NOT_SUPPORTED'] : []), ...(reply.complete && answeredParts === parts.length ? [] : ['PART_OF_THE_QUESTION_IS_OPEN'])];
      return finish(open.length ? 'partial' : 'answered', open);
    } finally { host.close(); }
  }

  /** Asks for plain text about passages that `ask` selected, and hands the text on as the gateway releases it. It is no checked answer: only `ask` checks claims. */
  tell(id: string, question: string, evidenceIds: string[], onText: (piece: string) => void): Promise<GatewayResult> {
    const { entry } = this.admission, maxOutputTokens = 256, micros = this.gateway.quote(entry.id, { inputTokensMax: 4000, maxOutputTokens, wallMs: 5000 }) ?? 0;
    return this.gateway.run({
      requestId: id, taskId: TASK_ID, taskDigest: this.#paid, idempotencyKey: `rehearsal:${id}`, attempt: 1, capability: 'reason', taskClass: 'planning', specialty: 'codebase_reasoning', sensitivity: 'internal', riskTier: 'low', minAcceptedPpm: 900_000, wallMs: 5000,
      authorization: this.world.signed(this.#grant, 'inference.local', { type: 'model', id: entry.id, dataClass: 'internal_engineering' }, { cost: { currency: 'USD', micros } }),
      input: { kind: 'chat', messages: [{ role: 'user', content: question }], output: { kind: 'text' }, evidenceIds, maxEvidenceBytes: 20_000, maxOutputTokens, temperatureMilli: 0, seed: 1 },
    }, undefined, onText);
  }

  /** The checks of the route that the question names, always together, and the passages that the search finds. */
  async #evidence(host: Host, question: string, f: Filter, hold: (what: 'passage', code: string) => void): Promise<{ candidates: SelectionCandidate[]; groups: EvidenceGroup[]; contradictions: Contradiction[]; missing: { reason: string; count: number }[] }> {
    const candidates = new Map<string, SelectionCandidate>(), groups: EvidenceGroup[] = [], missing: { reason: string; count: number }[] = [], hits = new Map<string, Hit>();
    const add = (h: Hit, role: SelectionCandidate['role']): string => { if (!candidates.has(h.chunkId)) { candidates.set(h.chunkId, { id: h.chunkId, role, kind: h.lane === 'research' ? 'adr' : 'studioos_source', text: h.text, source: this.#ref(h) }); hits.set(h.chunkId, h); } return h.chunkId; };
    const route = /\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[^\s,?]*)/.exec(question);
    if (route) {
      let t: WorkflowTrace | null = null;
      try { t = await traceWorkflow({ method: route[1]!, path: route[2]! }, { graph: host.graph, source: host.source }); } catch (error) { if ((error as { code?: string }).code !== 'WORKFLOW_ROUTE_UNKNOWN') throw error; missing.push({ reason: 'the route does not exist at this commit', count: 1 }); }
      if (t) {
        const places = [t.route.ref, ...t.guards.map((g) => g.ref)], chunks = places.map((p) => host.store.chunksAt(p.path, p.startLine, p.endLine, f));
        groups.push({ id: 'access', claim: 'Who may use the route.', importance: 100, mandatory: true, needs: chunks.some((c) => !c.length) ? ['a-check-that-may-not-be-read'] : [...new Set(chunks.flat().map((h) => add(h, 'guard')))] });
        missing.push(...t.unknowns.map((u) => ({ reason: u.what, count: u.count })));
        for (const e of t.effects) if (e.kind === 'read' && !host.graph.outgoing('wrangler.toml', ['binds']).results.some((b) => b.reason === 'd1')) { missing.push({ reason: 'no database binding is declared', count: 1 }); break; }
      }
    }
    for (const { hit } of (await find(question, f, { store: host.store, graph: host.graph, commit: host.config.commit, fresh: () => host.filter() }, 8)).candidates) {
      if (looksLikeInstruction(hit.text)) { hold('passage', 'looks_like_an_instruction'); continue; }
      const standing = host.store.standing(hit);
      if (standing !== 'current') { hold('passage', `source_is_${standing}`); continue; }
      if (!candidates.has(hit.chunkId)) groups.push({ id: `passage-${groups.length}`, claim: 'What a passage says.', importance: Math.max(1, 60 - groups.length), mandatory: false, needs: [add(hit, hit.lane === 'research' ? 'design' : 'claim')] });
    }
    const contradictions: Contradiction[] = [], all = [...hits.values()];
    all.forEach((a, i) => { for (const b of all.slice(i + 1)) if (lines(a).some((x) => lines(b).some((y) => conflictBetween(cite(a, x)!, cite(b, y)!, question)))) contradictions.push({ a: a.chunkId, b: b.chunkId }); });
    return { candidates: [...candidates.values()], groups, contradictions, missing };
  }
  #ref(h: Hit): SourceRef {
    const code = h.lane === 'code' && h.locator.kind === 'lines' ? h.locator : null, { commit, repository } = this.config;
    return seal<'SourceRef'>({
      kind: 'SourceRef', id: deriveId('src', h.chunkId), project: PROJECT, taskId: TASK_ID, sourceSha: commit, policyVersion: POLICY, createdAt: this.world.now(), actor: { type: 'agent', id: 'agent:reader-1', profile: null }, links: [],
      sourceType: code ? 'git_blob' : 'drive_revision', locator: code ? `github:${repository}` : `research:${h.sourceId}`, revision: h.revision, path: code ? h.sourceId : null, startLine: code?.start ?? null, endLine: code?.end ?? null, contentDigest: sha256(h.text), rights: 'permitted', sensitivity: 'internal', observedAt: h.observedAt, evidenceState: 'observed',
    });
  }
}
/** The parts of a question. The check asks of every claim that it is about the question, and a claim is about one part. The route itself was looked up in the graph. */
const partsOf = (question: string): string[] => question.replace(/\s+with (?:GET|POST|PUT|PATCH|DELETE)\s+\/[^\s,?]*/, '').split(/, and (?=how|who|what|which|when)/).map((p) => `${p[0]!.toUpperCase()}${p.slice(1).replace(/\?$/, '')}?`);
const lines = (h: Hit): string[] => h.text.split('\n').filter((l) => l.trim().length > 20);
function cite(h: Hit, quote: string): Citation | null {
  const at = quote.trim() ? h.text.indexOf(quote) : -1;
  if (at < 0) return null;
  const line = (n: number): number => h.text.slice(0, n).split('\n').length - 1, l = h.locator;
  return { chunkId: h.chunkId, sourceId: h.sourceId, lane: h.lane, revision: h.revision, locator: l.kind === 'lines' ? { kind: 'lines', start: l.start + line(at), end: l.start + line(at + quote.length - 1) } : l, quote, chunkDigest: h.digest, rightsKey: h.rightsKey, fileDigest: h.fileDigest };
}

/** Parts of the acceptance that other sessions still have to deliver. A test holds this list against what the code does today. */
export const OUTSTANDING = [
  { issue: 93, what: 'the question command is not in main; this uses pull request 155' },
  { issue: 131, what: 'dropping an answer whose permission ended is not in main; this uses pull requests 157 and 210' },
  { issue: 132, what: 'the check of claims is not finished, and its repair for a quotation that starts with // or ends with a semicolon is not in main; this uses pull requests 194 and 264' },
] as const;

export function render(r: Receipt): string {
  const show = (s: string): string => s.slice(0, 19);
  return [
    `Question: ${r.question}`, `${r.status.toUpperCase()}${r.reasons.length ? ` (${r.reasons.join(', ')})` : ''}`, ...r.claims.map((c) => `  - ${c.text}.\n    "${c.quote}" ${c.source.startsWith('src') ? show(c.source) : c.source}, ${c.place}`),
    ...(r.withheld.length ? [`Held back: ${r.withheld.map((w) => `${w.count} ${w.what} (${w.code})`).join(', ')}`] : []), `Without a model: ${r.baseline.status}${r.baseline.reasons.length ? ` (${r.baseline.reasons.join(', ')})` : ''}`,
    `Budget: ${r.budget.state}, ${r.budget.calls} call(s), ${r.budget.micros} micros, ${r.budget.inputTokens} in, ${r.budget.outputTokens} out`, `Steps: ${r.trace.map((s) => `${s.step} ${s.result} ${s.count}`).join(' > ')}`, `Receipt: ${show(r.digest)}`, '',
  ].join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = mkdtempSync(join(tmpdir(), 'axal-rehearsal-'));
  try {
    const r = await Rehearsal.create({ dir: root }), out: Receipt[] = [];
    out.push(await r.ask(QUESTIONS.answered));
    r.script = SCRIPTS.partial; out.push(await r.ask(QUESTIONS.partial), await r.ask(QUESTIONS.refused));
    r.withdraw(0); r.restart(); r.script = SCRIPTS.answered; out.push(await r.ask(QUESTIONS.answered));
    r.close();
    if (process.argv.includes('--json')) console.log(JSON.stringify(out, null, 2));
    else { console.log('Everything here is invented, and the model is a script.\n'); console.log(out.map((x, i) => (i === 3 ? `After the note was withdrawn and the host restarted:\n${render(x)}` : render(x))).join('\n')); console.log(`Not complete yet: ${OUTSTANDING.map((o) => `#${o.issue} (${o.what})`).join('; ')}.`); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}
