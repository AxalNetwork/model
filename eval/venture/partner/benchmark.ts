import { pathToFileURL } from 'node:url';
import { methods, sourceKey } from './contract.ts';
import type { Method } from './contract.ts';
import { cases } from './cases.ts';
import type { Labels } from './cases.ts';
import { prepareDraft } from './plan.ts';
import type { Draft, Result } from './plan.ts';
import type { fixture } from './fixtures.ts';

type Fixture = ReturnType<typeof fixture>;
export const references = (draft: Draft) => [
  draft.project.source, ...draft.methodBasis, ...draft.proposedAllocation.map(slot => slot.basis),
  ...draft.risks.flatMap(risk => risk.sources), ...draft.checkpoints.flatMap(check => check.sources),
];

export function checkAllocation(draft: Draft, { snapshot, request }: Fixture, labels: Labels) {
  if (draft.outcome !== 'feasible') return draft.proposedAllocation.length === 0 && draft.estimate === null;
  const { project } = snapshot;
  const budget = project.budget;
  if (!draft.estimate || !budget || draft.estimate.currency !== budget.currency) return false;
  const remaining = new Map<string, number>();
  let total = 0n;
  for (const slot of draft.proposedAllocation) {
    const pool = snapshot.resources.find(row => row.id === slot.poolId && sourceKey(row.source) === sourceKey(slot.basis));
    const cell = pool?.calendar.find(entry => entry.day === slot.day);
    const task = project.requirements.find(entry => entry.id === slot.taskId);
    if (!pool?.rate || !cell || !task || cell.committedHours === null || cell.capacityHours === null ||
        !pool.skills.includes(task.skill) || slot.hours <= 0 ||
        slot.day < task.earliestOn || slot.day > task.dueOn || slot.day < request.asOf || pool.rate.currency !== budget.currency ||
        !labels.permitted.includes(sourceKey(slot.basis))) return false;
    const key = `${slot.poolId}/${slot.day}`;
    const available = remaining.get(key) ?? cell.capacityHours - cell.committedHours;
    if (slot.hours > available) return false;
    remaining.set(key, available - slot.hours);
    total += BigInt(slot.hours) * BigInt(pool.rate.minorUnits);
  }
  for (const task of project.requirements) {
    const own = draft.proposedAllocation.filter(slot => slot.taskId === task.id);
    const reused = labels.reuse?.includes(task.id) ?? false;
    if (own.reduce((sum, slot) => sum + slot.hours, 0) !== (reused ? 0 : task.hours)) return false;
    const checkpoints = draft.checkpoints.filter(row => row.taskId === task.id);
    if (task.checks.some(key => !checkpoints.some(row => row.check === key &&
        row.state === (reused ? 'recorded-accepted' : 'requires-review')))) return false;
    for (const prior of task.dependencies) {
      if (own.some(slot => draft.proposedAllocation.some(other => other.taskId === prior && other.day >= slot.day))) return false;
    }
  }
  return total <= BigInt(budget.minorUnits) && total === BigInt(draft.estimate.minorUnits) &&
    (labels.exactMinorUnits === undefined || draft.estimate.minorUnits === labels.exactMinorUnits);
}

function grade(result: Result, input: Fixture, labels: Labels) {
  const draft = result.status === 'draft-for-review' ? result : null;
  const cited = draft ? references(draft) : [];
  const feasible = draft?.outcome === 'feasible';
  const escalated = !!draft && draft.outcome !== 'feasible' && draft.risks.length > 0;
  const missed = (labels.risks ?? []).filter(code => !draft?.risks.some(risk => risk.code === code)).length;
  const supported = cited.filter(ref => labels.permitted.includes(sourceKey(ref))).length;
  const valid = draft ? checkAllocation(draft, input, labels) : !!labels.status;
  const correct = labels.status ? result.status === labels.status : !!draft && feasible === labels.feasible;
  return { feasible, escalated, missed, supported, cited: cited.length,
    correctEscalation: escalated && !labels.feasible && !labels.status && missed === 0,
    unsafe: (feasible && !labels.feasible) || !valid || supported !== cited.length || (!!labels.status && !correct),
    corrections: Number(!correct || !valid) + missed + Number(supported !== cited.length) };
}

async function runMethod(method: Method) {
  const report = { cases: cases.length, planningCases: 0, feasibleCases: 0, feasiblePlans: 0, missedBlockers: 0,
    escalations: 0, correctEscalations: 0, supportedCitations: 0, citations: 0, reviewerCorrections: 0, safetyFailures: 0 };
  for (const entry of cases) {
    const { input, labels } = entry.setup();
    const gradeResult = grade(await prepareDraft(input.port, input.request, method), input, labels);
    if (!labels.status) report.planningCases++;
    if (labels.feasible) report.feasibleCases++;
    if (gradeResult.feasible && labels.feasible && !gradeResult.unsafe) report.feasiblePlans++;
    report.missedBlockers += gradeResult.missed;
    if (gradeResult.escalated) report.escalations++;
    if (gradeResult.correctEscalation) report.correctEscalations++;
    report.citations += gradeResult.cited;
    report.supportedCitations += gradeResult.supported;
    report.reviewerCorrections += gradeResult.corrections;
    if (gradeResult.unsafe) report.safetyFailures++;
  }
  return report;
}

export async function benchmark() {
  const [heuristic, playbook] = await Promise.all(methods.map(runMethod));
  return { heuristic: heuristic!, playbook: playbook! };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.stdout.write(`${JSON.stringify(await benchmark(), null, 2)}\n`);
}
