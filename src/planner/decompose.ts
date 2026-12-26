import type { Budget, Task } from '#shared';
import { covers } from './paths.ts';
import type { StepProposal } from './plan.ts';
import type { Profile } from './profiles.ts';

/** Who does what. `reader`, `writer` and the checkers are actor ids; the planner never invents one. */
export type Assignments = { reader: string; writer: string; tester: string; reviewer: string; securityReviewer: string };
export type Decomposition = { ok: true; steps: StepProposal[] } | { ok: false; code: 'NO_WRITER_PROFILE' | 'UNKNOWN_PROFILE'; message: string };

/** Changes land in this order: schema, then runtime, then API, then interface. */
const WRITE_ORDER = ['d1-specialist', 'runtime-specialist', 'mcp-specialist', 'worker-developer', 'react-developer'];
const READER: Record<Exclude<Task['taskType'], 'change'>, string> = { question: 'repository-architect', research: 'research-librarian', diagnosis: 'release-engineer', benchmark: 'inference-specialist', review: 'repository-architect' };
const slug = (profile: string): string => profile.split('-')[0] ?? profile;

/**
 * The deterministic template for a task. It uses no model. The result is only a proposal: createPlan
 * checks it exactly as it checks a proposal from a model.
 */
export function decompose(root: Task, options: { profiles: ReadonlyMap<string, Profile>; assign: Assignments; tests: readonly string[] }): Decomposition {
  const { profiles, assign, tests } = options;
  const steps: Omit<StepProposal, 'budget'>[] = [];
  const reads = [...new Set([...root.readPaths, ...root.writePaths])].sort();
  const check = (key: string, title: string, profile: string, assignee: string, verifies: string, dependsOn: string[]): void => {
    steps.push({ key, title, objective: `Check the result of ${verifies} against the acceptance criteria.`, taskType: 'review', profile, assignee, dependsOn, verifies, readPaths: reads, writePaths: [], tests: [...tests] });
  };

  if (root.taskType === 'change') {
    const groups = new Map<string, string[]>();
    for (const path of root.writePaths) {
      const profile = root.profile ?? narrowestWriter(profiles, path);
      if (!profile) return { ok: false, code: 'NO_WRITER_PROFILE', message: `no profile may write ${path}` };
      groups.set(profile, [...(groups.get(profile) ?? []), path]);
    }
    steps.push({ key: 'map', title: 'Map the impact', objective: `List the callers, contracts and tests affected by: ${root.objective}`.slice(0, 4000), taskType: 'research', profile: 'repository-architect', assignee: assign.reader, dependsOn: [], verifies: null, readPaths: reads, writePaths: [], tests: [] });
    let previous = 'map';
    const rank = (p: string): number => { const i = WRITE_ORDER.indexOf(p); return i < 0 ? WRITE_ORDER.length : i; };
    for (const [profile, writePaths] of [...groups].sort(([a], [b]) => rank(a) - rank(b) || (a < b ? -1 : 1))) {
      const change = `change-${slug(profile)}`, test = `test-${slug(profile)}`, security = `security-${slug(profile)}`;
      steps.push({ key: change, title: root.title, objective: root.objective, taskType: 'change', profile, assignee: assign.writer, dependsOn: [previous], verifies: null, readPaths: reads, writePaths, tests: [...tests] });
      check(test, 'Replay the tests', 'test-engineer', assign.tester, change, [change]);
      const needs = [change, test];
      if (root.riskTier !== 'low') { check(security, 'Review security', 'security-reviewer', assign.securityReviewer, change, [change, test]); needs.push(security); }
      check(`review-${slug(profile)}`, 'Review independently', 'independent-reviewer', assign.reviewer, change, needs);
      previous = change;
    }
  } else {
    const profile = root.profile ?? READER[root.taskType];
    steps.push({ key: 'answer', title: root.title, objective: root.objective, taskType: root.taskType, profile, assignee: assign.reader, dependsOn: [], verifies: null, readPaths: reads, writePaths: [], tests: [] });
    check('review', 'Check the evidence', 'independent-reviewer', assign.reviewer, 'answer', ['answer']);
  }
  const missing = steps.find((s) => !profiles.has(s.profile));
  if (missing) return { ok: false, code: 'UNKNOWN_PROFILE', message: `no profile ${missing.profile}` };
  return { ok: true, steps: steps.map((s) => ({ ...s, budget: share(root.budget, steps.length, (profiles.get(s.profile) as Profile).limits) })) };
}

/** The writer whose scope matches the path most closely, so agent runtime code goes to the runtime specialist. */
function narrowestWriter(profiles: ReadonlyMap<string, Profile>, path: string): string | null {
  const matches = [...profiles.values()].flatMap((p) => p.writeScopes.filter((scope) => covers(scope, path)).map((scope) => ({ id: p.id, length: scope.length })));
  return matches.sort((a, b) => b.length - a.length || (a.id < b.id ? -1 : 1))[0]?.id ?? null;
}

/** An equal share, rounded down so the total never exceeds the task, and never above the profile's limits. */
function share(total: Budget, parts: number, limits: Profile['limits']): Budget {
  const part = (n: number, max: number): number => Math.min(Math.floor(n / parts), max);
  return { currency: total.currency, maxCostMicros: Math.floor(total.maxCostMicros / parts), maxInputTokens: part(total.maxInputTokens, limits.maxInputTokens), maxOutputTokens: part(total.maxOutputTokens, limits.maxOutputTokens), maxWallMs: Math.max(1, part(total.maxWallMs, limits.maxWallMs)), maxAttempts: Math.min(total.maxAttempts, limits.maxAttempts) };
}
