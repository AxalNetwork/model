import { digestOf, type Clock } from '#shared';
import { VentureShadow, type DraftAdapter, type Scope, type VentureHost } from '../index.ts';
import { isAuthorization, isMeteredDraft, isReceipt, isWorkerRequest, workerSnapshot, WORKER_VERSION,
  type AdmissionInput, type AdmissionReceipt, type AdmissionStatus, type ShadowModel, type WorkerAuthorization, type WorkerResult } from './contract.ts';

export { isWorkerRequest, isWorkerResult, workerSnapshot, WORKER_VERSION } from './contract.ts';
export type { AdmissionInput, AdmissionReceipt, EvidenceDigest, MeteredDraft, ShadowModel, WorkerAuthorization, WorkerRequest, WorkerResult } from './contract.ts';

/** The authenticated Worker owns consent, current pins and the existing admission ledger. */
export interface WorkerHost extends VentureHost {
  /** Resolve the already-stamped intent for this authenticated caller. Scope and intent are lookup keys, never grants. */
  authorization(scope: Readonly<Scope>, intent: Readonly<Pick<AdmissionInput, 'operationId' | 'digest'>>): Promise<unknown>;
  hold(input: AdmissionInput): Promise<unknown>;
  move(input: AdmissionInput, status: 'attempted' | 'settled' | 'released' | 'reconcile', units: number): Promise<unknown>;
}
export interface WorkerScript {
  kind: 'scripted';
  draft(input: Parameters<DraftAdapter['draft']>[0] & Readonly<{ intentDigest: string; model: Readonly<ShadowModel>; maxMicros: number }>): Promise<unknown>;
}

const REFUSED = Object.freeze({ version: WORKER_VERSION, state: 'refused' } as const);
const UNKNOWN = Object.freeze({ version: WORKER_VERSION, state: 'unknown' } as const);
const MAX_OPERATIONS = 2048;
const MAX_IN_FLIGHT = 4;
const LEDGER_CLEANUP_MS = 1000;

function exactReceipt(value: unknown, intent: AdmissionInput, status: AdmissionStatus, units: number): value is AdmissionReceipt {
  return isReceipt(value) && value.operationId === intent.operationId && value.digest === intent.digest &&
    value.status === status && value.units === units && !value.replayed;
}

/** Stop waiting if the signal aborts. Once invoked, a late port call may still need reconciliation. */
async function cancellable(signal: AbortSignal, work: () => Promise<unknown>): Promise<unknown> {
  if (signal.aborted) return null;
  let cancel!: () => void;
  const stop = new Promise<null>(resolve => { cancel = () => resolve(null); });
  signal.addEventListener('abort', cancel, { once: true });
  try { return await Promise.race([stop, work()]); }
  finally { signal.removeEventListener('abort', cancel); }
}

/** One local fixture path with no gateway registration, network transport or publication port. */
export class WorkerShadow {
  readonly #deps: { clock: Clock; host: WorkerHost; script: WorkerScript };
  readonly #operations = new Set<string>();
  #running = 0;

  constructor(deps: { clock: Clock; host: WorkerHost; script: WorkerScript }) { this.#deps = deps; }

  async submit(input: unknown, cancellation?: AbortSignal): Promise<WorkerResult> {
    const { clock, host, script } = this.#deps;
    try {
      if (cancellation?.aborted || script.kind !== 'scripted') return REFUSED;
      const request = structuredClone(input);
      if (!isWorkerRequest(request)) return REFUSED;
      const venture = request.venture;
      const scope = Object.freeze({ tenant: venture.tenant, project: venture.project });
      const operationId = digestOf({ domain: WORKER_VERSION, ...scope, actor: venture.actor, operation: venture.requestId });
      if (this.#operations.has(operationId) || this.#operations.size >= MAX_OPERATIONS || this.#running >= MAX_IN_FLIGHT) return REFUSED;
      const timeout = AbortSignal.timeout(venture.budget.maxDurationMs);
      const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
      const deadline = clock.nowMs() + venture.budget.maxDurationMs;
      const timely = () => !signal.aborted && clock.nowMs() < deadline;
      const intent: AdmissionInput = Object.freeze({ operationId, digest: digestOf(request), tenant: venture.tenant,
        workload: 'venture-shadow', units: request.budget.maxMicros, rateRevision: request.budget.rateRevision,
      });
      const approvalKey = Object.freeze({ operationId, digest: intent.digest });
      const finish = (status: 'settled' | 'released' | 'reconcile', units: number) =>
        cancellable(AbortSignal.timeout(LEDGER_CLEANUP_MS), () => host.move(intent, status, units));
      const live = async (): Promise<WorkerAuthorization | null> => {
        if (!timely()) return null;
        const grant = structuredClone(await cancellable(signal, () => host.authorization(scope, approvalKey)));
        if (!timely() || !isAuthorization(grant) || grant.intentDigest !== intent.digest || grant.expiresAt <= clock.nowMs() ||
            grant.evidence.length !== venture.evidenceIds.length || new Set(grant.evidence.map(row => row.id)).size !== grant.evidence.length ||
            grant.evidence.some(row => !venture.evidenceIds.includes(row.id)) ||
            workerSnapshot(scope, request.snapshot.revision, grant.evidence) !== request.snapshot.digest) return null;
        return grant;
      };

      // Take the concurrency slot before the first await. Recheck the operation after live admission.
      this.#running++;
      try {
        const grant = await live();
        if (!grant || this.#operations.has(operationId) || this.#operations.size >= MAX_OPERATIONS) return REFUSED;
        this.#operations.add(operationId);
        const grantDigest = digestOf(grant);
        const current = async () => {
          const value = await live();
          return value !== null && digestOf(value) === grantDigest;
        };
        let settlement: AdmissionReceipt | null = null;
        let uncertain = false;
        let held = false;
        let scripted = false;
        const productHost: VentureHost = {
          entitlement: async () => {
            if (!await current()) return null;
            const entitlement = structuredClone(await cancellable(signal, () => host.entitlement(scope)));
            return await current() ? entitlement : null;
          },
          readEvidence: async (_scope, id) => {
            if (!await current()) return null;
            const artifact = structuredClone(await cancellable(signal, () => host.readEvidence(scope, id)));
            return digestOf(artifact) === grant.evidence.find(row => row.id === id)?.digest ? artifact : null;
          },
        };
        const prepareDraft = async (stillPermitted: () => Promise<boolean>): Promise<boolean> => {
          if (!await stillPermitted() || !timely()) return false;
          try {
            const hold = await cancellable(signal, () => host.hold(intent));
            if (exactReceipt(hold, intent, 'deferred', 0)) { uncertain = true; return false; }
            if (exactReceipt(hold, intent, 'refused', 0) || (isReceipt(hold) && hold.operationId === intent.operationId && hold.digest === intent.digest && hold.replayed)) return false;
            if (!exactReceipt(hold, intent, 'held', intent.units)) { uncertain = true; return false; }
            held = true;
            if (!await stillPermitted() || !timely()) return false;
            const attempt = await cancellable(signal, () => host.move(intent, 'attempted', intent.units));
            if (!exactReceipt(attempt, intent, 'attempted', intent.units)) { uncertain = true; return false; }
            return true;
          } catch { uncertain = true; return false; }
        };
        const adapter: DraftAdapter = { draft: async shown => {
          try {
            const draft = await cancellable(signal, () => {
              scripted = true;
              return script.draft(Object.freeze({ ...shown, signal, intentDigest: intent.digest,
                model: Object.freeze({ ...request.model }), maxMicros: intent.units,
              }));
            }).catch(() => null);
            if (!scripted) return null;
            const metered = structuredClone(draft);
            if (!isMeteredDraft(metered) || metered.intentDigest !== intent.digest || digestOf(metered.model) !== digestOf(request.model)) {
              uncertain = true;
              await finish('reconcile', 0);
              return null;
            }
            const receipt = await finish('settled', metered.usedMicros);
            if (!exactReceipt(receipt, intent, 'settled', metered.usedMicros)) { uncertain = true; return null; }
            settlement = structuredClone(receipt);
            return metered.usedMicros <= intent.units ? metered.draft : null;
          } catch { uncertain = true; return null; }
        } };
        const shadow = new VentureShadow({ clock, host: productHost, prepareDraft, adapter });
        const outcome = await shadow.admit(venture, signal);
        if (held && !scripted && !uncertain) {
          try { uncertain = !exactReceipt(await finish('released', 0), intent, 'released', 0); }
          catch { uncertain = true; }
        }
        if (outcome.outcome !== 'draft' || !settlement || !outcome.evidenceIds.length) return uncertain ? UNKNOWN : REFUSED;
        const proposal = { version: WORKER_VERSION, state: 'proposed', visibility: 'shadow-review', requiresHumanReview: true,
          provenance: { intentDigest: intent.digest, evidenceIds: outcome.evidenceIds, scopeDigest: outcome.scopeDigest, settlementDigest: digestOf(settlement) },
        } as const;
        return { ...proposal, digest: digestOf(proposal) };
      } finally { this.#running--; }
    } catch { return REFUSED; }
  }
}
