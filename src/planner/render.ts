import type { Claim } from '#shared';
import type { Plan } from './plan.ts';

const line = (s: string): string => s.replace(/\s+/g, ' ').replaceAll('|', '\\|');
const list = (items: readonly string[], none: string): string => (items.length ? items.map((i) => `- ${line(i)}`).join('\n') : none);

/**
 * The plan as Markdown for the person who approves it. The digest is what they approve. The plan only
 * links to its claims, so pass the claims to show why one is uncertain.
 */
export function renderPlan(plan: Plan, claims: readonly Claim[] = []): string {
  const { currency } = plan.budget;
  const why = (link: { id: string; digest: string }): string => { const c = claims.find((x) => x.id === link.id && x.digest === link.digest); return c ? c.uncertainty ?? 'reported by a source, not checked' : 'read the claim'; };
  const key = new Map(plan.steps.map((s) => [s.task.id, s.key]));
  return `# Plan for ${plan.rootTaskId}

**Approve this digest:** \`${plan.digest}\`

StudioOS commit \`${plan.sourceSha}\`, policy \`${plan.policyVersion}\`, requested by \`${plan.requestedBy}\`.

| # | Step | Profile | Who | After | Writes | Max cost | Attempts |
| --- | --- | --- | --- | --- | --- | --- | --- |
${plan.steps.map((s, i) => `| ${i + 1} | ${s.key}: ${line(s.task.title)} | ${s.task.profile} | ${s.assignee} | ${s.task.dependsOn.map((d) => key.get(d)).join(', ') || '-'} | ${s.task.writePaths.map((p) => `\`${line(p)}\``).join(', ') || '-'} | ${s.task.budget.maxCostMicros / 1e6} ${currency} | ${s.task.budget.maxAttempts} |`).join('\n')}

Total at most ${plan.totals.maxCostMicros / 1e6} ${currency}, ${plan.totals.maxInputTokens} input tokens, ${plan.totals.maxOutputTokens} output tokens and ${plan.totals.maxWallMs / 1000} seconds.

## Tests

${list([...new Set(plan.steps.flatMap((s) => s.tests))], 'None')}

## Not included

${list(plan.exclusions, 'Nothing was excluded.')}

## Uncertain claims

${list(plan.claims.filter((c) => c.uncertain).map((c) => `${c.claim.id} (${c.state}): ${why(c.claim)}`), 'None recorded.')}

## Sources

${list(plan.sources.map((s) => `${s.id} ${s.digest}`), 'None')}

## Rollback

${plan.rollback}
`;
}
