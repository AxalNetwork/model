/** The issue text a person would review. It follows the headings of StudioOS's task form and starts no instruction. */
import { digestOf } from '#shared';
import type { RelatedItem, Specification } from './contract.ts';

export const marker = (key: string, body: string, commit: string): string => `<!-- axal-plan:v1 key=${key} body=${body} commit=${commit} -->`;
export const bodyDigest = (body: string): string => digestOf(body);

/** A name with `@` goes in code, where it notifies nobody. */
const quiet = (text: string): string => text.replace(/(?<!\S)[^\s`]*@\w[^\s`]*/g, (token) => `\`${token}\``);
const list = (items: readonly string[], none = 'None.'): string => (items.length ? items.map((item) => `- ${quiet(item)}`).join('\n') : none);
const code = (text: string): string => `\`${text.replaceAll('`', '')}\``;

/** No commit, time or line number appears here, so the text changes only when the plan does. */
export function renderBody(spec: Specification, related: readonly RelatedItem[]): string {
  const write = spec.affected.filter((entry) => entry.role === 'write' || entry.role === 'create');
  const near = related.filter((item) => item.relation !== 'related' && item.relation !== 'same-plan');
  return [
    '> Proposed by a planning tool from a request. A person must review it. It assigns nobody and grants no permission.',
    '### Goal', list(spec.behaviour.map((item) => `${item.text}${item.testable ? '' : ' (not testable as written)'}`), 'The request states no observable behaviour.'),
    '### Scope', spec.steps.map((step, index) => `${index + 1}. ${step.title}${step.dependsOn.length ? ` (after ${step.dependsOn.join(', ')})` : ''}${step.doneWhen.length ? `: ${step.doneWhen.join(', ')}` : ''}`).join('\n'),
    `Out of scope:\n${list(spec.exclusions, 'Nothing was excluded by the request.')}`,
    '### Files owned', list(write.map((entry) => `${code(entry.path)} (${entry.role === 'create' ? 'new' : 'change'})`), 'Not known yet.'),
    '### Decision and migration numbers', list([...(spec.documentation.some((item) => item.path.includes('D<n>')) ? ['Decision: the number of this issue'] : []), ...(spec.migration.path ? [`Migration: ${code(spec.migration.path.split('/').at(-1)!)}`] : [])]),
    '### Dependencies', list([...spec.dependencies.map((item) => `#${item.issue} (${item.state}${item.via === null ? '' : `, through #${item.via}`})`), ...near.map((item) => `#${item.number}: ${item.relation}`)]),
    '### Done when', list(spec.acceptance.map((item) => `${item.id}. ${item.text}`)),
    '### Risk', `${spec.risk.level[0]!.toUpperCase()}${spec.risk.level.slice(1)}.\n${list(spec.risk.reasons, 'No risk was found by rule.')}`,
    '### Undo', list(spec.reversal),
    '### Open questions', list(spec.unknowns),
  ].join('\n\n');
}
