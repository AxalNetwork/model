/** Checks a plan again before anybody acts on it, and compares two revisions of a plan. */
import { canonicalize, digestOf } from '#shared';
import type { Plan, PlanComparison, PlanInput, Revalidation } from './contract.ts';
import { plan, planDigest, PLANNER_VERSION } from './plan.ts';

/**
 * A plan is valid only when planning again from today's facts gives the same
 * plan. The named reasons say what moved; `result-changed` catches the rest,
 * such as a new issue that duplicates the request.
 */
export function revalidate(old: Plan, now: PlanInput): Revalidation {
  const reasons: Revalidation['reasons'] = [];
  const add = (code: Revalidation['reasons'][number]['code'], detail: string, item: number | null = null): void => { reasons.push({ code, item, detail }); };
  if (planDigest(old) !== old.digest) add('plan-altered', 'the plan does not match its own digest');
  if (old.plannerVersion !== PLANNER_VERSION) add('planner-changed', `made by ${old.plannerVersion}, checked by ${PLANNER_VERSION}`);
  const fresh = plan(now);
  if (fresh.repository !== old.repository || fresh.commit !== old.commit) add('commit-moved', `planned at ${old.commit}, now ${fresh.commit}`);
  if (fresh.inputs.requestDigest !== old.inputs.requestDigest) add('request-changed', 'the request text is not the one that was planned');
  if (fresh.inputs.conventionsDigest !== old.inputs.conventionsDigest) add('conventions-changed', 'the working rules of the repository changed');
  if (fresh.proposal.blockers.some((item) => item.code === 'backlog-stale')) add('backlog-stale', 'the backlog must be read again first');
  if (fresh.proposal.blockers.some((item) => item.code === 'backlog-incomplete')) add('backlog-incomplete', 'the backlog was not read completely');
  // Read the state of every record the old plan used, even if the new plan no longer ranks it.
  const digests = new Map(fresh.inputs.records.map((record) => [`${record.kind} ${record.number}`, record.digest]));
  for (const record of old.inputs.records) {
    const was = `${record.kind} ${record.number}`;
    if (!digests.has(was)) {
      const issue = now.backlog.issues.find((item) => item.record.number === record.number);
      const pull = now.backlog.pulls.find((item) => item.record.number === record.number);
      if (record.kind === 'claim') digests.set(was, digestOf(now.backlog.claims.filter((claim) => claim.issue === record.number)));
      else if (record.kind === 'issue' && issue) digests.set(was, digestOf({ record: issue.record.evidenceDigest, updatedAt: issue.record.updatedAt, facts: issue.facts, milestone: issue.milestone }));
      else if (record.kind === 'pull' && pull) digests.set(was, digestOf({ record: pull.record.evidenceDigest, files: pull.files?.evidenceDigest ?? null }));
    }
    if (digests.get(was) !== record.digest) add(record.kind === 'claim' ? 'lease-changed' : record.kind === 'issue' ? 'issue-changed' : 'pull-changed', digests.has(was) ? `#${record.number} changed since the plan was made` : `#${record.number} is no longer in the backlog that was read`, record.number);
  }
  if (!reasons.length && fresh.digest !== old.digest) add('result-changed', `planning again gives another result: ${comparePlans(old, fresh).changes.map((change) => change.area).join(', ') || 'details'}`);
  return { valid: reasons.length === 0, reasons };
}

const AREAS: [string, (plan: Plan) => readonly string[]][] = [
  ['commit', (p) => [p.commit]],
  ['planner', (p) => [p.plannerVersion]],
  ['request', (p) => [p.inputs.requestDigest]],
  ['repository rules', (p) => [p.inputs.conventionsDigest]],
  ['kind', (p) => [p.specification.kind]],
  ['behaviour', (p) => p.specification.behaviour.map((item) => item.text)],
  ['exclusions', (p) => p.specification.exclusions],
  ['capabilities', (p) => p.specification.capabilities.map((item) => `${item.subject.name}: ${item.state}`)],
  ['paths', (p) => p.specification.affected.map((entry) => `${entry.role} ${entry.path}`)],
  ['decisions', (p) => p.specification.architecture.decisions.map((item) => `${item.id}${item.replaced ? ' (replaced)' : ''}`)],
  ['steps', (p) => p.specification.steps.map((step) => `${step.id} after ${step.dependsOn.join(', ') || 'nothing'}`)],
  ['dependencies', (p) => p.specification.dependencies.map((item) => `#${item.issue} ${item.state}`)],
  ['migration', (p) => [`${p.specification.migration.need}${p.specification.migration.destructive ? ', destructive' : ''}`]],
  ['security', (p) => p.specification.security.map((item) => item.rule)],
  ['tests', (p) => p.specification.tests.required.map((item) => `${item.kind} ${item.name}`)],
  ['acceptance', (p) => p.specification.acceptance.map((item) => item.text)],
  ['risk', (p) => [p.specification.risk.level, ...p.specification.risk.reasons]],
  ['effort', (p) => [`${p.specification.effort.low} to ${p.specification.effort.high}`]],
  ['ownership', (p) => [`${p.specification.ownership.slot ?? 'no slot'}, ${p.specification.ownership.milestone ?? 'no milestone'}`]],
  ['open questions', (p) => p.specification.unknowns],
  ['ignored text', (p) => p.ignored.map((item) => `${item.code} at ${item.where} line ${item.line}`)],
  ['related work', (p) => p.related.map((item) => `${item.kind} #${item.number} ${item.state} ${item.relation}`)],
  ['proposal', (p) => [`${p.proposal.operation}${p.proposal.target ? ` #${p.proposal.target}` : ''}`]],
  ['blockers', (p) => p.proposal.blockers.map((item) => `${item.code}: ${item.detail}`)],
  ['issue changes', (p) => p.proposal.diff.map((item) => canonicalize(item))],
];

/** What differs between two revisions, area by area. Order inside an area does not count. */
export function comparePlans(before: Plan, after: Plan): PlanComparison {
  const changes = AREAS.flatMap(([area, values]) => {
    const old = new Set(values(before));
    const now = new Set(values(after));
    const removed = [...old].filter((value) => !now.has(value));
    const added = [...now].filter((value) => !old.has(value));
    return removed.length || added.length ? [{ area, removed, added }] : [];
  });
  return { same: before.digest === after.digest, changes };
}
