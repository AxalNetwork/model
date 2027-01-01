import { digestOf } from '#shared';
import { asOwner, current, DENIED, grantDigest, hasSource, ownerOf, readGoal, scopeOf } from './authority.ts';
import { skills, stages, tracks } from './catalog.ts';
import { isContext, isContextEdit, isHandoff, VERSION, type ContextHost, type ContextSnapshot,
  type Gap, type GoalRecord, type HandoffProposal, type LearningPath, type Runtime, type Verdict } from './contracts.ts';

const verifiedAt = (gap: Gap, now: number): boolean => gap.state === 'verified' && (gap.validUntil === undefined || now < gap.validUntil);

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
    const live = () => watermark() === context.revision && current(this.#runtime, scope, record, grant) !== null &&
      clock.nowMs() < context.retainUntil;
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
      const edit = structuredClone(change);
      if (!isContextEdit(edit)) return DENIED;
      const read = this.#read(input);
      if (!read) return DENIED;
      const before = read.context;
      const dismiss = edit.dismiss ?? [];
      if (dismiss.some(id => !before.gaps.some(gap => gap.id === id))) return DENIED;
      const dismissed = [...new Set([...before.dismissedGapIds, ...dismiss])];
      const now = this.#runtime.clock.nowMs();
      const shareable = (id: string) => !dismissed.includes(id) && before.gaps.some(gap => gap.id === id && verifiedAt(gap, now));
      const approval = edit.approvedHandoffGapIds ?? before.approvedHandoffGapIds.filter(shareable);
      if (approval.some(id => !shareable(id))) return DENIED;
      const snapshot: ContextSnapshot = {
        ...before, language: edit.language ?? before.language, pace: edit.pace ?? before.pace,
        declaredSkills: edit.declaredSkills ?? before.declaredSkills, dismissedGapIds: dismissed, approvedHandoffGapIds: [...approval],
        ...(edit.learningGoal === undefined ? {} : { learningGoal: edit.learningGoal }),
      };
      const changed = (['language', 'pace', 'declaredSkills', 'dismissedGapIds', 'approvedHandoffGapIds', 'learningGoal'] as const)
        .filter(key => {
          const previous = before[key], proposed = snapshot[key];
          return previous === undefined || proposed === undefined ? previous !== proposed : digestOf(previous) !== digestOf(proposed);
        });
      if (changed.length) snapshot.revision++;
      return isContext(snapshot) && read.live() ? { ok: true, value: { snapshot: structuredClone(snapshot), changed } } : DENIED;
    } catch { return DENIED; }
  }

  learning(input: unknown): Verdict<LearningPath> {
    try {
      const read = this.#read(input);
      if (!read) return DENIED;
      const { context, record } = read;
      const skill = stages[record.stage].skill;
      const learningGoal = context.learningGoal ? { ...context.learningGoal, origin: 'user-statement' as const } : null;
      const restriction = record.priority !== 'clear' ? record.priority : context.learningGoal === null ? 'learning-opt-out'
        : learningGoal && learningGoal.skill !== skill ? 'learning-goal-mismatch' : null;
      const now = this.#runtime.clock.nowMs();
      const gap = restriction ? undefined : [...context.gaps].sort((a, b) => a.id < b.id ? -1 : 1)
        .find(row => verifiedAt(row, now) && row.skill === skill && !context.dismissedGapIds.includes(row.id) && !context.declaredSkills.includes(skill));
      if (!read.live()) return DENIED;
      return { ok: true, value: {
        version: VERSION, goalId: context.goalId, goalRevision: context.goalRevision, contextRevision: context.revision,
        language: context.language, preference: { pace: context.pace, source: 'declared' }, learningGoal,
        recommendation: gap ? { gapId: gap.id, source: gap.source, skill, ...skills[skill], milestone: 'Submit the exercise for feedback.' } : null,
        unknown: gap ? null : restriction ?? 'verified-gap-unavailable', alternative: context.learningGoal === null ? null : tracks[record.role].support[0] ?? null,
      } };
    } catch { return DENIED; }
  }

  /** Nothing sends the proposal. Rebuild it on every review against both current entitlements. */
  proposeHandoff(input: unknown, actor: string, facts: readonly string[]): Verdict<HandoffProposal> {
    try {
      if (typeof actor !== 'string' || !/^syn-[a-z0-9][a-z0-9-]{0,62}$(?![\s\S])/.test(actor) ||
          !Array.isArray(facts) || !facts.length || facts.length > 8 || new Set(facts).size !== facts.length) return DENIED;
      const proposedFacts = [...facts].sort();
      const read = this.#read(input);
      if (!read || read.record.priority !== 'clear') return DENIED;
      const { context, record } = read;
      if (actor === record.actor || proposedFacts.some(id => !context.approvedHandoffGapIds.includes(id) || context.dismissedGapIds.includes(id))) return DENIED;
      const gaps = new Map(context.gaps.map(gap => [gap.id, gap]));
      const selectedGaps = proposedFacts.map(id => gaps.get(id));
      const recipient = this.#recipient(record, actor);
      if (!recipient || this.#recipient(record, actor)?.digest !== recipient.digest || !read.live()) return DENIED;
      const now = this.#runtime.clock.nowMs();
      if (selectedGaps.some(gap => !gap || !verifiedAt(gap, now))) return DENIED;
      const body: Omit<HandoffProposal, 'digest'> = {
        version: VERSION, state: 'proposed', sender: ownerOf(record), recipient: recipient.owner,
        goalId: record.goalId, goalRevision: record.revision, contextRevision: context.revision, proposedFacts,
        factsDigest: digestOf(selectedGaps),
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
    return grant && owner && owner.actor === actor && tracks[record.role].support.includes(owner.role) ? { owner, digest: grantDigest(grant) } : null;
  }
}
