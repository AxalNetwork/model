/** Converts a synthetic or aggregate outcome into a reviewable plan. All inputs are offline. */
import { AxalError, compileSchema, digestOf } from '#shared';
import type { SourceRef } from '../../mirror/index.ts';
import { CAPABILITY_SCHEMA, DECK_CONTRACT_CHECKS, PREVIEW_CONTRACT_CHECKS, type Capability, type CapabilitySnapshot, type StudioContractAudit } from '../../workflows/map/index.ts';
import type { ChangeBrief } from '../technical/index.ts';
import type { Plan, PlanInput, Specification } from './contract.ts';
import { isPath, refusal } from './intake.ts';
import { plan } from './plan.ts';

export const OUTCOME_PLAN = 'axal.venture-outcome-plan/1' as const;

const probes = {
  inputs: ['available', 'missing'],
  retrieval: ['grounded', 'stale', 'unsupported'],
  model: ['valid', 'invalid', 'unavailable', 'deadline'],
  policy: ['allowed', 'expected-refusal', 'unexplained-refusal'],
  product: ['contract-passed', 'contract-failed'],
  experience: ['task-completed', 'blocked-after-valid-response'],
} as const;
type Probe = keyof typeof probes;
type Observation = { [K in Probe]: { probe: K; result: typeof probes[K][number]; evidence: string } }[Probe];
export interface RoleOutcome {
  commit: string;
  capability: string;
  corpus: 'synthetic' | 'aggregate';
  persona: Capability['selector']['persona'];
  observations: Observation[];
}

const key = { type: 'string', pattern: '^[a-z][a-z0-9-]{0,62}$(?![\\s\\S])' };
const digest = { type: 'string', pattern: '^sha256:[a-f0-9]{64}$(?![\\s\\S])' };
const commit = { type: 'string', pattern: '^[a-f0-9]{40}$(?![\\s\\S])' };
const validate = compileSchema({
  type: 'object', additionalProperties: false, required: ['commit', 'capability', 'corpus', 'persona', 'observations'],
  properties: {
    commit, capability: key, corpus: { enum: ['synthetic', 'aggregate'] }, persona: { enum: ['founder', 'investor', 'advisor', 'operating-partner'] },
    observations: { type: 'array', minItems: 1, maxItems: 12, items: { oneOf: Object.entries(probes).map(([probe, values]) => ({
      type: 'object', additionalProperties: false, required: ['probe', 'result', 'evidence'],
      properties: { probe: { const: probe }, result: { enum: values }, evidence: digest },
    })) } },
  },
});

/** Issued by a trusted local verification port. Outcome records carry only evidence ids. */
export type Reproduction = {
  commit: string; capability: string; routeId: string; test: SourceRef; evidence: string;
  fixture: 'synthetic'; expectedCase: 'failed'; negativeControl: 'passed';
};

export interface OutcomeOptions extends Omit<PlanInput, 'request'> {
  capabilities: CapabilitySnapshot;
  change?: ChangeBrief;
  studioAudit?: StudioContractAudit;
  /** Looks up a previously verified local receipt. It never runs tests or contacts the product. */
  reproduction?: (evidence: string) => Reproduction | null;
}

const causes = {
  'missing-data': ['Continue with an authorized synthetic input and compare against an empty fixture.', 'The empty fixture produces an explicit missing-data outcome and the populated control reaches the next step.'],
  'retrieval-failure': ['Replay retrieval with current and stale eligible sources while holding the model fixed.', 'Only current, supporting passages can substantiate a claim. Stale or unsupported evidence is reported.'],
  'model-error': ['Replay with identical evidence and a deterministic healthy runner and inject the recorded runner failure.', 'The healthy control returns the expected shape. Invalid, unavailable and timed-out responses are distinguishable.'],
  'policy-refusal': ['Replay the same request with allowed and denied synthetic grants and inspect the effect log.', 'The denied request refuses before any protected read or write. Expected refusal never proposes a defect.'],
  'policy-uncertain': ['Compare the observed refusal against the exact route policy and an allowed synthetic control.', 'Policy evidence explains the refusal or leaves the mismatch open for review.'],
  'product-contract-unverified': ['Replay the matched contract on synthetic inputs at the exact source pin, alongside a passing control.', 'Source declarations and the synthetic execution agree on the failure, or the defect remains unverified.'],
  'verified-product-defect': ['Run the pinned failing assertion and its passing control with synthetic product data.', 'The same failing assertion passes after the change, and the control, refusal and schema cases still pass.'],
  'ux-deficiency': ['Replay the task with a valid backend response and compare completion with an accessible next-action control.', 'The user can complete the step from the valid response. Denial and unavailable states remain distinguishable.'],
  'unknown': ['Capture missing stage evidence and run the smallest synthetic test that separates the remaining explanations.', 'A precise expected and observed result supports a single hypothesis, or the outcome remains open.'],
} as const;
type Cause = keyof typeof causes;
type Hypothesis = { cause: Cause; evidence: string[]; discriminatingTest: string; acceptance: string };
const hypothesesFor: Record<Probe, Partial<Record<string, Cause>>> = {
  inputs: { missing: 'missing-data' }, retrieval: { stale: 'retrieval-failure', unsupported: 'retrieval-failure' },
  model: { invalid: 'model-error', unavailable: 'model-error', deadline: 'model-error' },
  policy: { 'expected-refusal': 'policy-refusal', 'unexplained-refusal': 'policy-uncertain' }, product: {},
  experience: { 'blocked-after-valid-response': 'ux-deficiency' },
};
const describe = (cause: Cause, evidence: string[]): Hypothesis => ({ cause, evidence, discriminatingTest: causes[cause][0], acceptance: causes[cause][1] });

export interface OutcomePlan {
  schemaVersion: typeof OUTCOME_PLAN;
  repository: string;
  commit: string;
  capability: string;
  capabilityDigest: string;
  cause: Cause;
  hypotheses: Hypothesis[];
  components: { stage: string; ref: SourceRef }[];
  tests: { ref: SourceRef; basis: 'synthetic-reproduction' | 'source-assertion' | 'graph-candidate' }[];
  affectedContracts: {
    capability: string; data: Capability['data']; schemas: Capability['schemas']; change: string | null;
    omitted: { data: number; schemas: number; definitions: number };
  } | null;
  productContract: { kind: 'financial-model-read' | 'invoice-preview'; report: string; refs: SourceRef[]; ownerIssue: number } | null;
  requirements: string[];
  rollback: ChangeBrief['rollback'] | null;
  uncertainty: string[];
  issue: (Pick<Plan, 'proposal' | 'related' | 'retrieval'> & {
    specification: Pick<Specification, 'ownership' | 'risk' | 'acceptance' | 'migration'>;
  }) | null;
  requiresHumanReview: true;
  digest: string;
}

export function planOutcome(input: unknown, options: OutcomeOptions): OutcomePlan {
  if (validate(input).length) throw new AxalError('OUTCOME_INPUT', 'invalid synthetic or aggregate outcome');
  const outcome = input as RoleOutcome;
  const { facts, capabilities, change, studioAudit, reproduction } = options;
  const { digest: capabilityDigest, ...snapshot } = capabilities;
  if (snapshot.version !== CAPABILITY_SCHEMA || facts.repository !== snapshot.repository || facts.commit !== snapshot.commit || facts.graphDigest !== snapshot.graphDigest ||
    outcome.commit !== snapshot.commit || digestOf(snapshot) !== capabilityDigest) {
    throw new AxalError('OUTCOME_PIN', 'the outcome and capability graph must describe the same verified source pin');
  }
  if (change) {
    const { digest, ...body } = change;
    if (body.repository !== facts.repository || body.candidate !== facts.commit || digestOf(body) !== digest) {
      throw new AxalError('OUTCOME_PIN', 'the change brief must describe the candidate source pin');
    }
  }
  if (studioAudit) {
    const { digest, ...body } = studioAudit;
    if (body.version !== 'axal.studioos-contract-audit/1' || body.repository !== facts.repository || body.commit !== facts.commit ||
      body.graph !== facts.graphDigest || digestOf(body) !== digest) {
      throw new AxalError('OUTCOME_PIN', 'the product contract audit must describe the selected graph');
    }
  }
  const cap = capabilities.capabilities.find((one) => one.selector.id === outcome.capability && one.selector.persona === outcome.persona);
  if (!cap || refusal(cap.selector.id) || !/^[a-z][a-z0-9-]{0,62}$/.test(cap.selector.id)) throw new AxalError('OUTCOME_CAPABILITY', 'capability unavailable for this persona');
  const request = cap.selector;
  const acceptRef = (ref: SourceRef): boolean => ref.repository === facts.repository && ref.commit === facts.commit &&
    isPath(ref.path) && !refusal(ref.path) && facts.file(ref.path)?.ref.blob === ref.blob && ref.startByte >= 0 && ref.endByte > ref.startByte;
  const route = cap.route ? facts.route(request.method, request.path) : null;
  const routeEstablished = Boolean(cap.route && ['production', 'staged', 'preview'].includes(cap.route.status) && route && !route.truncated && route.hits.length === 1 &&
    route.hits[0]!.ref.startByte === cap.route.ref.startByte && route.hits[0]!.ref.path === cap.route.ref.path && acceptRef(cap.route.ref));
  const alternatives = new Map<Cause, Set<string>>();
  const add = (cause: Cause, id: string): void => {
    const ids = alternatives.get(cause) ?? new Set<string>();
    ids.add(id);
    alternatives.set(cause, ids);
  };
  const observed = (probe: Probe, result: string): boolean => outcome.observations.some((one) => one.probe === probe && one.result === result);
  const uncertainty: string[] = [];
  if (!routeEstablished) uncertainty.push('The selected capability has no uniquely verified mounted route.');
  const components: OutcomePlan['components'] = [];
  const tests: OutcomePlan['tests'] = [];
  const receiptRefs: SourceRef[] = [];
  for (const one of outcome.observations) {
    const kind = hypothesesFor[one.probe][one.result];
    if (kind) add(kind, one.evidence);
    if (one.probe !== 'product' || one.result !== 'contract-failed') continue;
    const receipt = routeEstablished ? reproduction?.(one.evidence) : null;
    if (receipt && receipt.evidence === one.evidence && receipt.commit === facts.commit && receipt.routeId === cap.route?.id &&
      receipt.capability === outcome.capability && receipt.fixture === 'synthetic' && receipt.expectedCase === 'failed' &&
      receipt.negativeControl === 'passed' && acceptRef(receipt.test) && facts.file(receipt.test.path)?.role === 'test') {
      add('verified-product-defect', one.evidence);
      receiptRefs.push(receipt.test);
    } else {
      add('product-contract-unverified', one.evidence);
      uncertainty.push('The failed contract observation lacks a same-pin synthetic reproduction with a passing control.');
    }
  }
  const signatures = new Map<Probe, Set<string>>();
  for (const { probe, result } of outcome.observations) {
    const results = signatures.get(probe) ?? new Set<string>();
    results.add(result);
    signatures.set(probe, results);
  }
  const contradictory = [...signatures.values()].some((results) => results.size > 1);
  if (contradictory || alternatives.size > 1) uncertainty.push('The observations support competing outcomes. Replay the discriminating controls before deciding.');
  const first = alternatives.keys().next().value;
  const directlySupported = first !== 'ux-deficiency' || (observed('product', 'contract-passed') && observed('policy', 'allowed'));
  if (!directlySupported) uncertainty.push('The UX hypothesis needs a valid product response and an allowed policy control.');
  const cause: Cause = !contradictory && alternatives.size === 1 && directlySupported && first !== 'product-contract-unverified' ? first! : 'unknown';
  const hypotheses = [...alternatives].map(([kind, ids]) => describe(kind, [...ids].sort())).sort((a, b) => a.cause.localeCompare(b.cause, 'en'));
  if (cause === 'unknown') hypotheses.push(describe('unknown', []));
  if (routeEstablished) {
    components.push({ stage: 'route', ref: cap.route!.ref });
    for (const { ref, step, ambiguity, sends } of cap.links) {
      if (ambiguity || !acceptRef(ref)) continue;
      if (step === 'test') {
        if (sends === 'answer' || sends === 'refusal') tests.push({ ref, basis: 'source-assertion' });
      } else components.push({ stage: step, ref });
    }
    for (const service of cap.services) if (acceptRef(service.ref)) components.push({ stage: 'service', ref: service.ref });
    for (const one of cap.unresolved) uncertainty.push(`${one.stage} has ${one.count} unresolved source evidence entries.`);
    const adjacent = facts.tests([...new Set(components.map((one) => one.ref.path))]);
    for (const item of adjacent.hits.slice(0, 15)) if (acceptRef(item.ref)) tests.push({ ref: item.ref, basis: 'graph-candidate' });
    if (adjacent.truncated || adjacent.gaps.length) uncertainty.push('The related test inventory is incomplete.');
  }
  tests.unshift(...receiptRefs.map((ref) => ({ ref, basis: 'synthetic-reproduction' as const })));
  const selected = hypotheses.find((one) => one.cause === cause)!;
  const unique = <T>(list: T[], identify: (one: T) => string): T[] => [...new Map(list.map((one) => [identify(one), one])).values()];
  const refs = unique(components, (one) => `${one.stage} ${one.ref.path} ${one.ref.startByte}`).slice(0, 60);
  const relevantChange = change && refs.some(({ ref }) => change.dependencies.parts.some((part) =>
    part.ref.commit === ref.commit && part.ref.path === ref.path && part.ref.startByte < ref.endByte && ref.startByte < part.ref.endByte));
  let productContract: OutcomePlan['productContract'] = null;
  const checklist: string[] = [];
  if (routeEstablished && studioAudit) {
    const financial = studioAudit.financial;
    if (financial.state !== 'unknown' && financial.reached.some((route) => route.route === cap.route!.id && route.path === cap.route!.path && route.method === request.method) &&
      acceptRef(financial.consumer) && acceptRef(financial.declaration)) {
      productContract = { kind: 'financial-model-read', report: studioAudit.digest, refs: [financial.consumer, financial.declaration], ownerIssue: 11240 };
      checklist.push(...DECK_CONTRACT_CHECKS);
    } else {
      const previews = studioAudit.previews.calls.filter((one) => one.mounted.some((route) => route.route === cap.route!.id && route.path === cap.route!.path &&
        route.method === request.method) && acceptRef(one.ref));
      if (previews.length) {
        productContract = { kind: 'invoice-preview', report: studioAudit.digest, refs: previews.map((one) => one.ref), ownerIssue: 11194 };
        checklist.push(...PREVIEW_CONTRACT_CHECKS);
      }
    }
    if (productContract) uncertainty.push('The product contract audit describes declared source compatibility. It supplies no live outcome or reproduction receipt.');
  }
  const important = (table: string | null, ref?: SourceRef): number => {
    if (productContract?.kind === 'financial-model-read' && table === 'financial_models') return 0;
    if (ref && productContract?.refs.some((source) => source.path === ref.path && source.startByte < ref.endByte && ref.startByte < source.endByte)) return 0;
    return 1;
  };
  const data = routeEstablished ? cap.data.filter((one) => acceptRef(one.ref))
    .sort((a, b) => important(a.table, a.ref) - important(b.table, b.ref)) : [];
  const schemas = routeEstablished ? [...cap.schemas].sort((a, b) => important(a.table) - important(b.table)).slice(0, 20).map((one) => {
    const definitions = one.definitions.filter(acceptRef).slice(0, 4);
    return { ...one, definitions, incomplete: one.incomplete || definitions.length !== one.definitions.length };
  }) : [];
  const contracts = routeEstablished ? {
    capability: request.id, data: data.slice(0, 40), schemas, change: relevantChange ? change.digest : null,
    omitted: {
      data: cap.data.length - Math.min(data.length, 40),
      schemas: cap.schemas.length - schemas.length,
      definitions: cap.schemas.reduce((sum, one) => sum + one.definitions.length, 0) - schemas.reduce((sum, one) => sum + one.definitions.length, 0),
    },
  } : null;
  const wantsIssue = cause === 'verified-product-defect' || cause === 'ux-deficiency';
  let issue: OutcomePlan['issue'] = null;
  if (routeEstablished && wantsIssue) {
    // Keep GitHub reconciliation in the existing planner. No requester text, runtime ids or commands enter the issue.
    const handler = productContract?.refs[0]?.path ?? refs.find((one) => one.stage === 'service')?.ref.path ?? cap.route!.ref.path;
    const title = `${cause === 'verified-product-defect' ? 'Contract regression' : 'Missing next action'} for ${request.id} ${request.method} ${cap.route!.path}`;
    const draft = plan({ ...options, request: {
      title, kind: cause === 'verified-product-defect' ? 'defect' : 'feature',
      body: `Change \`${handler}\`.\nExpected behaviour\n- ${selected.acceptance}\n${checklist.map((line) => `- ${line}\n`).join('')}Out of scope\n- Hosting, access expansion and live product operations.`,
    } });
    const owner = productContract ? options.backlog.issues.find(({ record }) => record.number === productContract.ownerIssue && record.state === 'open') : null;
    const proposal = owner && draft.proposal.operation !== 'no-op'
      ? { ...draft.proposal, operation: 'defer' as const, intended: 'update' as const, target: owner.record.number,
        baseline: { updatedAt: owner.record.updatedAt, evidenceDigest: owner.record.evidenceDigest }, diff: [],
        reason: `The source audit identifies open issue #${owner.record.number} for this contract.`,
        blockers: [...draft.proposal.blockers, { code: 'duplicate' as const, detail: 'Existing product contract issue requires reconciliation.', item: owner.record.number }] }
      : draft.proposal;
    const { ownership, risk, acceptance, migration } = draft.specification;
    issue = { proposal, related: draft.related, retrieval: draft.retrieval, specification: { ownership, risk, acceptance, migration } };
  }
  const result = {
    schemaVersion: OUTCOME_PLAN, repository: facts.repository, commit: facts.commit, capability: request.id, capabilityDigest,
    cause, hypotheses, components: refs, tests: unique(tests, (one) => `${one.basis} ${one.ref.path} ${one.ref.startByte}`).slice(0, 25),
    affectedContracts: contracts, productContract, requirements: [selected.acceptance, ...checklist, 'Preserve role, company and sponsor boundaries on the offline control.'],
    rollback: relevantChange ? change.rollback : null, uncertainty: [...new Set(uncertainty)], issue, requiresHumanReview: true as const,
  };
  return { ...result, digest: digestOf(result) };
}
