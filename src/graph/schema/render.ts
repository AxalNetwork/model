/** The report for a person: what breaks, where, and in which order to release. */
import type { SourceRef } from '../../mirror/index.ts';
import { COMPUTED, FINDING_CLASSES, type SchemaFinding, type SchemaImpact } from './impact.ts';

const place = (ref: SourceRef | null): string => (ref ? `${ref.path}:${ref.startLine}` : 'no place');
const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const TITLES: Record<(typeof FINDING_CLASSES)[number], string> = {
  definite: 'Definite: SQLite refuses these', probable: 'Probable: these run, and what they give can differ', unknown: 'Unknown: the text does not say', unsupported: 'Unsupported: the change could not be read',
};

export function renderSchemaImpact(report: SchemaImpact, options: { most?: number } = {}): string {
  const most = options.most ?? 40;
  const out: string[] = [`# Schema change ${report.base.commit.slice(0, 12)} to ${report.candidate.commit.slice(0, 12)}`, '', 'Read from the files of both commits. No database was opened, and what production holds is not known here.', ''];
  for (const item of report.databases) out.push(`- ${item.database}: ${item.tables.base} tables before, ${item.tables.candidate} after, ${item.newMigrations.length} new migrations`);
  out.push('', '## What changes', '');
  if (!report.changes.length) out.push('Nothing.');
  for (const change of report.changes.slice(0, most)) out.push(`- \`${change.id}\` ${change.detail} (${change.database}, ${place(change.definition)}${change.was ? `; defined before at ${place(change.was)}` : ''})`);
  if (report.changes.length > most) out.push(`- and ${report.changes.length - most} more`);
  out.push('', '## Old and new together', '', '| Worker | Schema | Definite | Probable | Result |', '| --- | --- | --- | --- | --- |');
  for (const item of report.combinations) out.push(`| ${item.worker === 'base' ? 'old' : 'new'} | ${item.schema === 'base' ? 'old' : 'new'} | ${item.definite} | ${item.probable} | ${item.verdict} |`);
  out.push('', '## Order', '', ...report.sequence.map((step, index) => `${index + 1}. ${step}`));
  const line = (item: SchemaFinding): string => {
    const routes = item.routes.length ? ` Reached by ${item.routes.slice(0, 3).map((route) => `${route.method} ${route.path}`).join(', ')}${item.routes.length > 3 ? ` and ${item.routes.length - 3} more` : ''}.` : '';
    const guards = item.decides.length ? ` **It decides who is let in:** ${[...new Set(item.decides.map((one) => `${one.guard} (${place(one.ref)})`))].slice(0, 3).join(', ')}.` : '';
    const result = item.queryResult ? ' SQLite returns no row because the query fails.' : '';
    return `- ${place(item.consumer.ref)} \`${item.consumer.symbol.split('#')[1] ?? item.consumer.symbol}\` ${item.what}.${result} ${item.worker === 'both' ? 'Both Workers' : item.worker === 'base' ? 'Old Worker' : 'New Worker'}, ${item.schema === 'base' ? 'old' : 'new'} schema. Changed at ${place(item.definition)}.${routes}${guards}`;
  };
  for (const cls of FINDING_CLASSES) {
    const all = report.findings.filter((item) => item.class === cls);
    const list = all.filter((item) => item.what !== COMPUTED);
    out.push('', `## ${TITLES[cls]} (${all.length})`, '', ...(list.length ? list.slice(0, most).map(line) : all.length ? [] : ['None found.']));
    if (all.length > list.length) out.push(`- ${all.length - list.length} statements name their table at run time. They are in the machine-readable report`);
    if (list.length > most) out.push(`- and ${list.length - most} more in the machine-readable report`);
  }
  if (report.advice.length) out.push('', '## Check before release', '', ...report.advice.map((item) => `- ${item.text}${item.findings.length ? ` (${item.findings.length} findings)` : ''}`));
  out.push('', '## Tests to run first', '', `The whole suite stays required (${report.tests.scope}). ${report.tests.others} more tests follow these.`, '', '| | Test | Why |', '| --- | --- | --- |', ...report.tests.first.map((test) => `| ${test.rank} | ${test.path} | ${cell(test.reasons[0]?.text ?? '')} |`));
  out.push('', '## What is not known', '', ...(report.gaps.length ? report.gaps.slice(0, most).map((gap) => `- ${gap.code}: ${gap.detail}${gap.ref ? ` (${place(gap.ref)})` : ''}`) : ['Nothing was left out that this reader knows of.']), '', `Report ${report.digest}`, '');
  return out.join('\n');
}
