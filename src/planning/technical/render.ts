/** The brief as Markdown for a person. */
import type { SourceRef } from '../../mirror/index.ts';
import type { TechnicalBrief } from './contract.ts';

const list = (items: string[], none: string): string => (items.length ? items.map((item) => `- ${item}`).join('\n') : none);

export function renderBrief(brief: TechnicalBrief): string {
  const { incident, plan } = brief;
  // A line of the release that failed can be another line here, so it says which commit it is of.
  const at = (ref: SourceRef | null): string => (ref ? ` (\`${ref.path}:${ref.startLine}\`${ref.commit === brief.commit ? '' : ` at \`${ref.commit.slice(0, 12)}\``})` : '');
  const part = (title: string, body: string): string => `## ${title}\n\n${body}`;
  const out = [
    `# ${plan?.specification.title ?? 'No plan yet'}`,
    `Made from ${brief.from === 'incident' ? 'an incident' : 'a request'} at \`${brief.repository}@${brief.commit}\`. A person must review it. It starts nothing.`,
  ];
  if (incident) out.push(part('Incident', [`**${incident.standing === 'verified' ? 'Verified' : 'Not verified'}.** ${[...incident.because, ...incident.missing.map((item) => `needed: ${item}`)].join('; ')}`, list(incident.evidence.map((item) => `${item.at}: ${item.what}`), 'No complete evidence.'), list(incident.causes.map((cause) => `**${cause.status}** ${cause.claim}${at(cause.refs[0] ?? null)}`), 'No cause is known.'), ...(incident.weighed ? [list(incident.weighed.map((cause) => `Weighed, **${cause.evidence}**: ${cause.claim}${cause.against.length ? ` Against: ${cause.against.join(', ')}.` : ''}${cause.missing.length ? ` Needed: ${cause.missing.join(', ')}.` : ''}`), 'No other cause was weighed.')] : [])].join('\n\n')));
  if (plan) {
    if (plan.proposal.blockers.length) out.push(part('Blocked by', list(plan.proposal.blockers.map((item) => item.detail), '')));
    out.push(
      part('Source to read', list(brief.sources.map((item) => `**${item.role}** \`${item.path}\`: ${item.why}${item.symbols.length ? `. Holds ${item.symbols.map((symbol) => `\`${symbol.name}\``).join(', ')}` : ''}`), 'Not known.')),
      part('Existing parts to build on', list(brief.reuse.map((item) => `\`${item.name}\`${at(item.ref)}: ${item.why}. Used by ${item.usedByFiles} files`), 'None was found.')),
      part('Depends on', list(brief.dependencies.map((item) => `${item.kind} \`${item.name}\`: ${item.why}${at(item.ref)}`), 'Nothing was found.')),
      part('Risks', list(brief.risks.map((item) => `${item.text}${at(item.ref)}`), 'None was found by rule.')),
      part('Steps', brief.sequence.map((step, index) => [`${index + 1}. **${step.title}**${step.dependsOn.length ? ` after ${step.dependsOn.join(', ')}` : ''}`, ...step.paths.map((path) => `   - File: \`${path}\``), ...step.read.slice(0, 3).map((ref) => `   - Read first:${at(ref)}`), ...step.fixes.map((fix) => `   - Possible fix (${fix.kind}): ${fix.what}${at(fix.at)}`), ...step.proof.map((text) => `   - Done when: ${text}`), `   - Undo: ${step.undo}`].join('\n')).join('\n')),
      part('Tests', [`Run first, of ${brief.tests.reached} that the change reaches. The full suite is always required.`, list(brief.tests.first.map((item) => `\`${item.path}\`: ${item.why}`), 'No existing test was found.'), 'To write:', list(brief.tests.write, 'None.')].join('\n\n')),
      part('Accepted when', list(brief.acceptance.map((item) => `${item.id}. ${item.text}`), 'Not known.')),
    );
  }
  out.push(part('Rollback', list(brief.rollback, 'Nothing to undo.')), part('Check after release', list(brief.verification, 'Not known.')), part('Open questions', list(brief.unknowns, 'None.')));
  return `${out.join('\n\n')}\n`;
}
