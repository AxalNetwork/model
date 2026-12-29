import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendRevocation, outsideGit, type ExportIndex, type LedgerEntry } from '../../intake/index.ts';
import { allowRag, config, keyOf, PURPOSE, ROOT, tabsOf, url, type Row } from '../../intake/test/synthetic.ts';

/**
 * Writes an invented export to practise the import with. No company, person or figure in it is real.
 *
 *   node src/retrieval/test/practice.ts <new folder> [first|changed|withdrawn]
 *
 * `first` makes the folder. `changed` brings a new revision of one file, and `withdrawn` takes one back.
 */
export const STAGES = ['first', 'changed', 'withdrawn'] as const;
export type Stage = (typeof STAGES)[number];
const FEE = (rate: string) => `# Terms of Fund Alder\n\nThe management fee of Fund Alder is ${rate} of commitments a year.\n`;
const HOTEL = '# Expenses\n\nA hotel night on a business trip is paid up to 165 euros.\n';
const files = (stage: Stage) => [
  { n: 1, name: 'fund-terms.md', type: 'text/markdown', revision: stage === 'first' ? 'r1' : 'r2', text: FEE(stage === 'first' ? '2.1%' : '1.9%') },
  { n: 2, name: 'expenses.md', type: 'text/markdown', revision: 'r1', text: HOTEL },
  // Nobody has decided about this one, so the import must not open it.
  { n: 3, name: 'undecided.md', type: 'text/markdown', revision: 'r1', text: '# Salaries\n\nThe chief of Orvane earns 88,000 euros a year.\n' },
];

export function writePractice(folder: string, stage: Stage = 'first'): void {
  const dir = join(folder, 'export');
  if (stage === 'first') mkdirSync(folder, { mode: 0o700 });
  outsideGit(folder); chmodSync(folder, 0o700); mkdirSync(join(dir, 'files'), { recursive: true, mode: 0o700 });
  for (const d of [dir, join(dir, 'files')]) chmodSync(d, 0o700);
  const put = (path: string, x: string) => { writeFileSync(path, x, { mode: 0o600 }); chmodSync(path, 0o600); }, json = (name: string, x: unknown) => put(join(folder, name), `${JSON.stringify(x, null, 2)}\n`);
  const all = files(stage), asOf = `2026-01-${15 + STAGES.indexOf(stage)}T00:00:00Z`;
  for (const f of all) put(join(dir, 'files', f.name), f.text);
  const index: ExportIndex = { schemaVersion: 'intake-export/1', capturedAt: '2026-01-14T00:00:00Z', files: all.map((f) => ({ file: `files/${f.name}`, locator: url(f.n), revision: f.revision, mimeType: f.type, parents: [ROOT], isShortcut: false, trashed: false })) };
  json('export/export.json', index);
  const rows = all.map((f): Row => [`A-${f.n}`, f.n, f.revision]), decisions = all.filter((f) => f.n !== 3).flatMap((f) => allowRag(f.n).map((d) => ({ ...d, id: `${d.id}-${f.revision}`, revision: f.revision })));
  const revocations: LedgerEntry[] = stage === 'withdrawn' ? appendRevocation([], { sourceKey: keyOf(2), uses: 'all', reason: 'withdrawn', actor: 'owner', at: asOf }) : [];
  json('register.json', { tabs: tabsOf(rows, rows) });
  json('config.json', config({ asOf, decisions, revocations }));
  json('access.json', { reader: { principal: 'practice', purpose: PURPOSE, scopes: ['practice'], lanes: ['research'] }, decisions: [], revocations, repositoryKey: 'none' });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [folder, stage = 'first'] = process.argv.slice(2);
  if (!folder || !STAGES.includes(stage as Stage)) { console.error('usage: practice.ts <new folder> [first|changed|withdrawn]'); process.exitCode = 2; }
  else { writePractice(folder, stage as Stage); console.log(`written: ${stage}`); }
}
