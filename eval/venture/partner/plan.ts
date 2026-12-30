import {
  compare, dayMs, draftIssues, isDay, methods, playbookIssues, policy, prerequisiteIssues,
  requestIssues, resourceIssues, snapshotIssues, sourceKey, workIssues,
} from './contract.ts';
import type {
  Method, Money, PartnerPort, Prerequisite, Project, Request, Requirement, Resource, RiskCode, ScopedEvidence, Snapshot, Source, Work,
} from './contract.ts';

type Served = Extract<Snapshot, { status: 'served' }>;
type Risk = { taskId: string | null; code: RiskCode; state: 'blocking' | 'unknown'; question: string; sources: Source[] };
type Allocation = { taskId: string; poolId: string; day: string; hours: number; basis: Source };
type Checkpoint = { taskId: string; check: string; state: 'requires-review' | 'recorded-accepted'; sources: Source[] };
export type Draft = {
  status: 'draft-for-review'; policyVersion: typeof policy.version; method: Method;
  outcome: 'feasible' | 'blocked' | 'unknown';
  project: Pick<Project, 'type' | 'objective' | 'startOn' | 'dueOn' | 'source'>;
  quote: Project['quote']; ordering: 'stable-task-id' | 'retrieved-deadline-first'; methodBasis: Source[]; work: Requirement[]; proposedAllocation: Allocation[];
  estimate: Money | null; risks: Risk[]; checkpoints: Checkpoint[];
  alternative: 'defer-and-verify'; nextStep: 'review-proposal' | 'resolve-recorded-blockers';
};
export type Result = Draft | { status: 'refused' | 'unavailable' | 'invalid' };
const requestKeys = ['tenantId', 'companyId', 'projectId', 'actorId', 'role', 'revision', 'asOf', 'action'] as const;

function sameScope(row: ScopedEvidence, request: Request) {
  return row.tenantId === request.tenantId && row.companyId === request.companyId &&
    row.projectId === request.projectId && row.audience === request.role;
}

function visible<T extends ScopedEvidence>(rows: T[], request: Request, grants: Set<string>, issues: (row: unknown) => unknown[]) {
  return rows.filter(row => sameScope(row, request) && row.source &&
    grants.has(sourceKey(row.source)) && row.knownOn <= request.asOf)
    .map(row => {
      if (issues(row).length || !isDay(row.knownOn)) throw new Error('invalid-scoped-evidence');
      return row;
    })
    .sort((a, b) => compare(sourceKey(a.source), sourceKey(b.source)));
}

function uniqueSources(sources: Source[]) {
  return [...new Map(sources.map(ref => [sourceKey(ref), ref])).entries()]
    .sort(([a], [b]) => compare(a, b)).map(([, ref]) => ref);
}

const offset = (date: string, days: number) => new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10);
const stamp = (value: string) => Date.parse(value) / dayMs;
type AddRisk = (code: RiskCode, state: Risk['state'], question: string, taskId?: string, basis?: Source[]) => void;

function reusableWork(task: Requirement, rows: Work[], asOf: string, risk: AddRisk) {
  const relevant = rows.filter(row => row.workKey === task.workKey);
  const active = relevant.filter(row => row.state !== 'cancelled');
  const current = active[0];
  if (!current) return undefined;
  const basis = relevant.map(row => row.source);
  const inconsistent = active.some(row => row.receiptId !== current.receiptId || row.state !== current.state ||
    row.acceptedOn !== current.acceptedOn || [...row.verifiedChecks].sort().join('/') !== [...current.verifiedChecks].sort().join('/'));
  if (inconsistent || relevant.some(row => row.state === 'cancelled' && row.receiptId === current.receiptId)) {
    risk('duplicate-work', 'blocking', 'Which recorded receipt is current?', task.id, basis);
    return undefined;
  }
  if (current.state === 'in-progress') {
    risk('duplicate-work', 'blocking', 'Can the existing work cover this requirement?', task.id, basis);
    return undefined;
  }
  if (current.state !== 'accepted' || !current.acceptedOn || current.acceptedOn > asOf || current.acceptedOn > current.knownOn ||
      !task.checks.every(check => current.verifiedChecks.includes(check))) {
    risk('incomplete-delivery', 'blocking', 'Who can verify the remaining delivery checks?', task.id, basis);
    return undefined;
  }
  return current;
}

function taskOrder(work: Requirement[], method: Method, risk: AddRisk) {
  const waiting = new Map(work.map(task => [task.id, task]));
  const ordered: Requirement[] = [];
  while (waiting.size) {
    const ready = [...waiting.values()].filter(task => task.dependencies.every(dependency => !waiting.has(dependency)));
    ready.sort((a, b) => (method === 'playbook' ? compare(a.dueOn, b.dueOn) : 0) || compare(a.id, b.id));
    const task = ready[0];
    if (!task) {
      risk('dependency-cycle', 'blocking', 'Which dependency should be removed or corrected to break the cycle?');
      break;
    }
    ordered.push(task);
    waiting.delete(task.id);
  }
  return ordered;
}

type Calendar = Map<string, number | null>;
type Pool = { row: Resource; free: Calendar };
function calendarOf(row: Resource) {
  const free: Calendar = new Map();
  for (const cell of row.calendar) {
    if (!isDay(cell.day) || free.has(cell.day) ||
        (cell.capacityHours !== null && cell.committedHours !== null && cell.committedHours > cell.capacityHours)) return null;
    free.set(cell.day, cell.capacityHours === null || cell.committedHours === null ? null : cell.capacityHours - cell.committedHours);
  }
  return free;
}

function poolsOf(rows: Resource[], risk: AddRisk) {
  const pools = new Map<string, Pool>();
  const signatures = new Map<string, string>();
  for (const row of rows) {
    const free = calendarOf(row);
    const signature = JSON.stringify([
      [...row.skills].sort(), row.rate?.currency, row.rate?.minorUnits,
      [...row.calendar].sort((a, b) => compare(a.day, b.day)).map(cell => [cell.day, cell.capacityHours, cell.committedHours]),
    ]);
    const previous = pools.get(row.id);
    if (!free || (previous && signatures.get(row.id) !== signature)) {
      risk('schedule-conflict', 'blocking', 'Which capacity record and existing commitments are correct?', undefined,
        previous ? [previous.row.source, row.source] : [row.source]);
    } else if (!previous) {
      pools.set(row.id, { row, free });
      signatures.set(row.id, signature);
    }
  }
  return [...pools.values()];
}

type Candidate = { pool: Pool; slots: Allocation[]; finish: string; cost: bigint };
function fit(task: Requirement, pool: Pool, earliest: string) {
  let remaining = task.hours;
  let unknown = false;
  const slots: Allocation[] = [];
  for (let on = earliest; on <= task.dueOn && remaining > 0; on = offset(on, 1)) {
    const available = pool.free.get(on);
    if (available == null) {
      unknown = true;
      continue;
    }
    const hours = Math.min(available, remaining);
    if (hours > 0) slots.push({ taskId: task.id, poolId: pool.row.id, day: on, hours, basis: pool.row.source });
    remaining -= hours;
  }
  return { slots, finish: remaining === 0 ? slots.at(-1)?.day : undefined, unknown };
}

function schedule(tasks: Requirement[], pools: Pool[], project: Project, reuse: Map<string, Work>, risk: AddRisk) {
  const completion = new Map<string, string>();
  const allocations: Allocation[] = [];
  const budget = project.budget;
  let cost = 0n;
  if (!budget) return { allocations, estimate: null };
  for (const task of tasks) {
    if (reuse.has(task.id)) continue;
    const earliest = task.dependencies.reduce((on, id) => {
      const completedOn = completion.get(id);
      return completedOn && completedOn >= on ? offset(completedOn, 1) : on;
    }, task.earliestOn);
    if (earliest > task.dueOn) {
      risk('schedule-window', 'blocking', 'Can this deadline move after the planned predecessor completes?', task.id);
      break;
    }
    const compatible = pools.filter(pool => pool.row.skills.includes(task.skill));
    if (compatible.length === 0) {
      if (pools.length === 0) risk('missing-capacity', 'unknown', 'Where is the authorized capacity calendar?', task.id);
      else risk('skill-mismatch', 'blocking', 'Which recorded pool can supply the required skill?', task.id, pools.map(pool => pool.row.source));
      break;
    }
    const candidates: Candidate[] = [];
    let unknownCapacity = false;
    let unknownRate = false;
    let otherCurrency = false;
    let overBudget = false;
    for (const pool of compatible) {
      const { slots, finish, unknown } = fit(task, pool, earliest);
      if (!finish) {
        unknownCapacity ||= unknown;
        continue;
      }
      const rate = pool.row.rate;
      if (!rate) unknownRate = true;
      else if (rate.currency !== budget.currency) otherCurrency = true;
      else {
        const price = BigInt(task.hours) * BigInt(rate.minorUnits);
        if (cost + price > BigInt(budget.minorUnits)) overBudget = true;
        else candidates.push({ pool, slots, finish, cost: price });
      }
    }
    candidates.sort((a, b) => compare(a.finish, b.finish) ||
      (a.cost < b.cost ? -1 : a.cost > b.cost ? 1 : compare(a.pool.row.id, b.pool.row.id)));
    const best = candidates[0];
    if (!best) {
      const basis = compatible.map(pool => pool.row.source);
      if (unknownCapacity) risk('missing-capacity', 'unknown', 'Can the missing daily capacity or commitments be verified?', task.id, basis);
      if (unknownRate) risk('rate-unrecorded', 'unknown', 'What rate applies to the compatible capacity?', task.id, basis);
      if (unknownCapacity || unknownRate) break;
      if (otherCurrency) risk('currency-mismatch', 'blocking', 'Can the recorded budget and rate be supplied in the same currency?', task.id, basis);
      if (overBudget) risk('budget-exceeded', 'blocking', 'Can scope or the budget be revised for this draft?', task.id, basis);
      if (!otherCurrency && !overBudget) risk('schedule-conflict', 'blocking', 'Can the deadline or capacity change for this planning order?', task.id, basis);
      break;
    }
    for (const slot of best.slots) best.pool.free.set(slot.day, (best.pool.free.get(slot.day) ?? 0) - slot.hours);
    cost += best.cost;
    allocations.push(...best.slots);
    completion.set(task.id, best.finish);
  }
  return { allocations, estimate: { minorUnits: Number(cost), currency: budget.currency } };
}

function buildDraft(view: Served, request: Request, method: Method, grants: Set<string>): Draft {
  const { project } = view;
  const resources = visible(view.resources, request, grants, resourceIssues);
  const workRows = visible(view.work, request, grants, workIssues);
  const prerequisites = visible(view.prerequisites, request, grants, prerequisiteIssues);
  const playbooks = visible(view.playbooks, request, grants, playbookIssues).filter(row => {
    if (!isDay(row.observedOn) || row.observedOn > row.knownOn) throw new Error('invalid-playbook-date');
    return row.projectType === project.type && stamp(request.asOf) - stamp(row.observedOn) <= policy.playbookAgeDays;
  });
  const work = [...project.requirements].sort((a, b) => compare(a.id, b.id) || compare(a.workKey, b.workKey));
  if (![project.startOn, project.dueOn, ...work.flatMap(task => [task.earliestOn, task.dueOn])].every(isDay) ||
      workRows.some(row => row.acceptedOn !== null && !isDay(row.acceptedOn))) throw new Error('invalid-evidence-date');

  const findings = new Map<string, Risk>();
  const risk: AddRisk = (code, state, question, taskId, basis = []) => {
    const key = `${taskId ?? ''}/${code}`;
    const prior = findings.get(key);
    findings.set(key, { taskId: taskId ?? null, code, state: prior?.state === 'blocking' ? prior.state : state,
      question, sources: uniqueSources([project.source, ...basis, ...(prior?.sources ?? [])]) });
  };
  if (project.offer === 'withdrawn' || project.quote.state === 'withdrawn' || project.quote.state === 'rejected') {
    risk('offer-withdrawn', 'blocking', 'Is there a separate current offer that can be reviewed?');
  } else if (project.offer === 'unknown' || project.quote.state === 'unknown') {
    risk('offer-unavailable', 'unknown', 'Can the current offer and quote state be verified?');
  }
  if (!project.budget) risk('budget-unrecorded', 'unknown', 'What is the recorded budget for this scope?');
  if (project.startOn < request.asOf || stamp(project.dueOn) - stamp(project.startOn) >= policy.maxPlanDays ||
      project.dueOn < project.startOn) risk('schedule-window', 'blocking', 'What current planning dates fit the supported 31-day window?');
  const ids = new Set(work.map(task => task.id));
  if (ids.size !== work.length || new Set(work.map(task => task.workKey)).size !== work.length) {
    risk('duplicate-work', 'blocking', 'Which requirements refer to the same unit of work?');
  }
  const sourcesByPrerequisite = new Map<string, Prerequisite[]>();
  for (const row of prerequisites) {
    const rows = sourcesByPrerequisite.get(row.id) ?? [];
    rows.push(row);
    sourcesByPrerequisite.set(row.id, rows);
  }
  const checkpoints: Checkpoint[] = [];
  const reuse = new Map<string, Work>();
  for (const task of work) {
    if (task.earliestOn < project.startOn || task.dueOn > project.dueOn || task.dueOn < task.earliestOn) {
      risk('schedule-window', 'blocking', 'Can the milestone be moved within the project window?', task.id);
    }
    const supporting: Source[] = [project.source];
    const recorded = reusableWork(task, workRows, request.asOf, risk);
    if (recorded) {
      reuse.set(task.id, recorded);
      supporting.push(recorded.source);
    }
    for (const key of task.dependencies.filter(dependency => !ids.has(dependency))) {
      const rows = sourcesByPrerequisite.get(key) ?? [];
      const refs = rows.map(row => row.source);
      if (rows.length === 0 || rows.some(row => row.state !== 'verified')) {
        const knownPending = rows.length > 0 && rows.every(row => row.state === 'pending');
        risk('missing-prerequisite', knownPending ? 'blocking' : 'unknown',
          'Which prerequisite evidence still needs review or reconciliation?', task.id, refs);
      } else {
        supporting.push(...refs);
      }
    }
    for (const check of task.checks) checkpoints.push({ taskId: task.id, check,
      state: recorded ? 'recorded-accepted' : 'requires-review', sources: uniqueSources(supporting) });
  }

  for (const task of work) {
    const recorded = reuse.get(task.id);
    if (!recorded?.acceptedOn) continue;
    for (const dependency of task.dependencies.filter(key => ids.has(key))) {
      const prior = reuse.get(dependency);
      if (!prior?.acceptedOn || prior.acceptedOn > recorded.acceptedOn) {
        risk('incomplete-delivery', 'blocking', 'Can the recorded delivery be reconciled with its prerequisite work?',
          task.id, prior ? [recorded.source, prior.source] : [recorded.source]);
      }
    }
  }

  const retrieved = method === 'playbook' ? playbooks.at(0) : undefined;
  const ordered = taskOrder(work, retrieved ? 'playbook' : 'heuristic', risk);
  const pools = poolsOf(resources, risk);
  const proposed = findings.size ? null : schedule(ordered, pools, project, reuse, risk);
  const risks = [...findings.values()].sort((a, b) => compare(a.taskId ?? '', b.taskId ?? '') || compare(a.code, b.code));
  const outcome = risks.some(finding => finding.state === 'blocking') ? 'blocked' : risks.length ? 'unknown' : 'feasible';
  const { type, objective, startOn, dueOn, source } = project;
  return { status: 'draft-for-review', policyVersion: policy.version, method, outcome,
    project: { type, objective, startOn, dueOn, source }, quote: project.quote,
    ordering: retrieved ? 'retrieved-deadline-first' : 'stable-task-id',
    methodBasis: [retrieved?.source ?? project.source], work, proposedAllocation: outcome === 'feasible' ? proposed?.allocations ?? [] : [],
    estimate: outcome === 'feasible' ? proposed?.estimate ?? null : null, risks, checkpoints,
    alternative: 'defer-and-verify', nextStep: outcome === 'feasible' ? 'review-proposal' : 'resolve-recorded-blockers' };
}

export async function prepareDraft(port: PartnerPort, input: Request, method: Method): Promise<Result> {
  if (requestIssues(input).length || !isDay(input.asOf) || !methods.includes(method)) return { status: 'invalid' };
  const request = Object.freeze({ ...input });
  if (request.role === 'other' || request.action !== 'prepare-draft') return { status: 'refused' };
  let view: Snapshot;
  try {
    view = await port.read(request);
  } catch {
    return { status: 'unavailable' };
  }
  if (snapshotIssues(view).length) return { status: 'invalid' };
  if (view.status === 'denied') return { status: 'refused' };
  if (view.status !== 'served') return { status: 'unavailable' };
  const { access, epoch } = view;
  if (requestKeys.some(key => request[key] !== view.request[key]) || access.actorId !== request.actorId ||
      access.role !== request.role || access.projectRead !== 'granted' || access.consent !== 'granted' || !access.eligible) {
    return { status: 'refused' };
  }
  const grants = new Set(view.grants.map(sourceKey));
  if (!grants.has(sourceKey(view.project.source))) return { status: 'refused' };
  let draft: Draft;
  try {
    draft = structuredClone(buildDraft(view, request, method, grants));
    if (draftIssues(draft).length) return { status: 'invalid' };
  } catch {
    return { status: 'invalid' };
  }
  try {
    if (await port.confirm(request, epoch) !== true) return { status: 'refused' };
  } catch {
    return { status: 'unavailable' };
  }
  return draft;
}
