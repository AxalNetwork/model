import { AxalError } from '#shared';
import { MAX_SIMILARITY } from '../../holdout/index.ts';
import { similarity } from '../../spec/index.ts';
import { assertRoleGoalCase, type RoleGoalCase } from './contract.ts';

/** In-memory development rehearsal of split checks. Real custody and admission stay in #219. */
export function compareSplits(exposed: readonly RoleGoalCase[], proposed: readonly RoleGoalCase[], cutoffMs: number) {
  if (!Number.isSafeInteger(cutoffMs) || cutoffMs < 0 || exposed.length > 512 || proposed.length > 512) {
    throw new AxalError('ROLE_GOAL_SPLIT', 'invalid split boundary or case count');
  }
  exposed.forEach(assertRoleGoalCase);
  proposed.forEach(assertRoleGoalCase);
  const pastIds = new Set(exposed.map(one => one.input.id));
  const seenGroups = new Set(exposed.flatMap(one => one.groups));
  const pastSources = new Set(exposed.flatMap(one => one.input.evidence.map(source => source.digest)));
  const text = (one: RoleGoalCase) => [one.input.goal, ...one.input.evidence.map(e => e.summary)].join('\n');
  const priorText = exposed.map(text);
  let ids = 0, groups = 0, nearDuplicates = 0, sourceOverlap = 0;
  let timeOverlap = exposed.filter(one => one.input.asOfMs > cutoffMs).length;
  for (const c of proposed) {
    if (pastIds.has(c.input.id)) ids++;
    if (c.groups.some(key => seenGroups.has(key))) groups++;
    if (c.input.evidence.some(e => pastSources.has(e.digest))) sourceOverlap++;
    if (c.input.asOfMs <= cutoffMs) timeOverlap++;
    const prompt = text(c);
    if (priorText.some(other => similarity(other, prompt) > MAX_SIMILARITY)) nearDuplicates++;
    priorText.push(prompt);
    pastIds.add(c.input.id);
    c.groups.forEach(key => seenGroups.add(key));
    c.input.evidence.forEach(source => pastSources.add(source.digest));
  }
  return { ids, groups, nearDuplicates, timeOverlap, sourceOverlap };
}
