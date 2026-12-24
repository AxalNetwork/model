import { sha256 } from '../canonical.ts';
import type { IntakeConfig } from '../cli.ts';
import { sourceKeyOf } from '../locator.ts';
import type { Tab } from '../register.ts';
import type { Observation, RightsDecision, Use } from '../types.ts';

/** Invented data. The word SYNTHETIC is in every id, so a real record cannot be mistaken for one of these. */
export const AS_OF = '2026-01-15T00:00:00Z';
export const PURPOSE = 'internal_engineering_research';
export const ROOT = 'SYNTHETIC-root-folder';
export const EXCLUDED = 'SYNTHETIC-business-folder';
export const fileId = (n: number | string) => `SYNTHETIC-file-${n}`;
export const url = (n: number | string) => `https://docs.google.com/document/d/${fileId(n)}/edit`;
export const keyOf = (n: number | string) => sourceKeyOf(url(n), { tab: '', entryId: '' });
export const HEAD_R = ['Entry ID', 'Title', 'Link', 'Revision', 'Status', 'Superseded By', 'Private Notes'];
export const HEAD_E = ['Entry ID', 'Title', 'Link', 'Revision'];
export type Row = [id: string, n: number | string, revision?: string, status?: string, by?: string, title?: string];
const resRow = ([id, n, rev = 'r1', status = 'active', by = '', title = `Synthetic study number ${n}`]: Row) => [id, title, n === '' ? '' : url(n), rev, status, by, 'SECRET-NOTE'];

export const tabsOf = (resources: Row[], evidence: Row[]): Tab[] => [
  { name: 'Resources', rows: [HEAD_R, ...resources.map(resRow)] },
  { name: 'Evidence', rows: [HEAD_E, ...evidence.map((r) => resRow(r).slice(0, 4))] },
];
export const observe = (n: number | string, over: Partial<Observation> = {}): Observation => ({
  locator: url(n), revision: 'r1', contentDigest: sha256(`synthetic ${n}`), mimeType: 'text/markdown',
  parents: ['SYNTHETIC-subfolder', ROOT], isShortcut: false, trashed: false, capturedAt: '2026-01-10T00:00:00Z', ...over,
});
export const allow = (n: number | string, use: Use, over: Partial<RightsDecision> = {}): RightsDecision => ({
  id: `d-${n}-${use}`, sourceKey: keyOf(n), revision: 'r1', use, verdict: 'allow', purpose: PURPOSE,
  evidence: ['synthetic licence note'], preparedBy: 'preparer', reviewer: 'reviewer',
  decidedAt: '2026-01-11T00:00:00Z', expiresAt: '2026-07-11T00:00:00Z', ...over,
});
export const allowRag = (n: number | string) => (['storage', 'indexing', 'retrieval'] as const).map((u) => allow(n, u));
export const config = (over: Partial<IntakeConfig> = {}): IntakeConfig => {
  const columns = { entryId: 'Entry ID', title: 'Title', locator: 'Link', revision: 'Revision' };
  return {
    asOf: AS_OF, purpose: PURPOSE, scope: { approvedFolders: [ROOT], excludedFolders: [EXCLUDED] },
    resource: { tab: 'Resources', columns: { ...columns, status: 'Status', supersededBy: 'Superseded By' } },
    evidence: { tab: 'Evidence', columns }, ...over,
  };
};
