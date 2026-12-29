import { digestOf } from '#shared';
import { asOwner, current, DENIED, hasSource, ownerOf, readGoal, scopeOf } from './authority.ts';
import { skills, stages, tracks } from './catalog.ts';
import { isContext, isContextEdit, isHandoff, VERSION, type ContextHost, type ContextSnapshot,
  type GoalRecord, type HandoffProposal, type LearningPath, type Runtime, type Verdict } from './contracts.ts';

export class VentureContext {
  readonly #runtime: Runtime<ContextHost>;

  constructor(runtime: Runtime<ContextHost>) {
    this.#runtime = runtime;
  }

  #read(input: unknown) {
    const goal = readGoal(this.#runtime, input);
    if (!goal || goal.record.stop) return null;
    const { record, grant } = goal, scope = scopeOf(record), { host, clock } = this.#runtime;
    const data = host.context(Object.freeze(scope), record.goalId);
    if (!isContext(data)) return null;
    const context = structuredClone(data);
    if (context.actor !== record.actor || context.role !== record.role ||
        context.tenant !== scope.tenant || context.project !== scope.project || context.goalId !== record.goalId ||
        context.grantId !== grant.id || context.grantRevision !== grant.revision || context.goalRevision !== record.revision ||
        new Set(context.gaps.map(gap => gap.id)).size !== context.gaps.length ||
        !context.gaps.every(gap => hasSource(grant, gap.source, record.role))) return null;
    const watermark = () => host.contextRevision(Object.freeze(scope), record.goalId);
    const live = () => current(this.#runtime, scope, record, grant) !== null &&
      watermark() === context.revision && clock.nowMs() < context.retainUntil;
    return live() ? { context, record, live } : null;
  }

  exportOwn(input: unknown): Verdict<ContextSnapshot> {
    try {
      const read = this.#read(input);
      return read ? { ok: true, value: read.context } : DENIED;
    } catch { return DENIED; }
  }

  /** Return a proposed user change. The host persists it and advances its watermark, if authorized. */
  edit(input: unknown, change: unknown): Verdict<{ snapshot: ContextSnapshot; changed: string[] }> {
    try {
      if (!isContextEdit(change)) return DENIED;
      const read = this.#read(input);
      if (!read) return DENIED;
      const before = read.context;
      const dismiss = change.dismiss ?? [];
      if (dismiss.some(id => !before.gaps.some(gap => gap.id === id))) return DENIED;
      const dismissed = [...new Set([...before.dismissedGapIds, ...dismiss])];
      const approval = change.approvedHandoffGapIds ?? before.approvedHandoffGapIds.filter(id => !dismissed.includes(id));
      if (approval.some(id => dismissed.includes(id) || !before.gaps.some(gap => gap.id === id && gap.state === 'verified'))) return DENIED;
      const snapshot: ContextSnapshot = {
        ...before, language: change.language ?? before.language, pace: change.pace ?? before.pace,
        declaredSkills: change.declaredSkills ?? before.declaredSkills, dismissedGapIds: dismissed, approvedHandoffGapIds: [...approval],
      };
      const changed = (['language', 'pace', 'declaredSkills', 'dismissedGapIds', 'approvedHandoffGapIds'] as const)
        .filter(key => digestOf(snapshot[key]) !== digestOf(before[key]));
      if (changed.length) snapshot.revision++;
      return isContext(snapshot) ? { ok: true, value: { snapshot: structuredClone(snapshot), changed } } : DENIED;
    } catch { return DENIED; }
  }

  learning(input: unknown): Verdict<LearningPath> {
    try {
      const read = this.#read(input);
      if (!read) return DENIED;
      const { context, record } = read;
      const skill = stages[record.stage].skill;
      const gap = record.priority === 'clear' ? context.gaps.find(row => row.state === 'verified' && row.skill === skill &&
        !context.dismissedGapIds.includes(row.id) && !context.declaredSkills.includes(skill)) : undefined;
      return { ok: true, value: {
        version: VERSION, goalId: context.goalId, goalRevision: context.goalRevision, contextRevision: context.revision,
        language: context.language, preference: { pace: context.pace, source: 'declared' },
        recommendation: gap ? { gapId: gap.id, source: gap.source, skill, ...skills[skill], milestone: 'Submit the exercise for feedback.' } : null,
        unknown: gap ? null : record.priority === 'clear' ? 'verified-gap-unavailable' : record.priority, alternative: tracks[record.role].support[0] ?? null,
      } };
    } catch { return DENIED; }
  }

  /** Nothing sends the proposal. Rebuild it on every review against both current entitlements. */
  proposeHandoff(input: unknown, actor: string, facts: readonly string[]): Verdict<HandoffProposal> {
    try {
      if (typeof actor !== 'string' || !/^syn-[a-z0-9][a-z0-9-]{0,62}$(?![\s\S])/.test(actor) ||
          !Array.isArray(facts) || !facts.length || facts.length > 8 || new Set(facts).size !== facts.length) return DENIED;
      const read = this.#read(input);
      if (!read || read.record.priority !== 'clear') return DENIED;
      const { context, record } = read;
      if (actor === record.actor || facts.some(id => !context.approvedHandoffGapIds.includes(id) ||
          context.dismissedGapIds.includes(id) || !context.gaps.some(gap => gap.id === id && gap.state === 'verified'))) return DENIED;
      const recipient = this.#recipient(record, actor);
      if (!recipient || !read.live()) return DENIED;
      const body: Omit<HandoffProposal, 'digest'> = {
        version: VERSION, state: 'proposed', sender: ownerOf(record), recipient,
        goalId: record.goalId, goalRevision: record.revision, contextRevision: context.revision, proposedFacts: [...facts].sort(),
      };
      const proposal = { ...body, digest: digestOf(body) };
      return isHandoff(proposal) ? { ok: true, value: proposal } : DENIED;
    } catch { return DENIED; }
  }

  checkHandoff(input: unknown, proposal: unknown): Verdict<'proposed'> {
    try {
      if (!isHandoff(proposal)) return DENIED;
      const refreshed = this.proposeHandoff(input, proposal.recipient.actor, proposal.proposedFacts);
      return refreshed.ok && digestOf(refreshed.value) === digestOf(proposal) ? { ok: true, value: 'proposed' } : DENIED;
    } catch { return DENIED; }
  }

  #recipient(record: GoalRecord, actor: string) {
    const scope = scopeOf(record);
    const grant = this.#runtime.host.recipient(Object.freeze(scope), actor);
    const owner = grant && asOwner(grant, scope, this.#runtime.clock.nowMs());
    return owner && owner.actor === actor && tracks[record.role].support.includes(owner.role) ? owner : null;
  }
}
