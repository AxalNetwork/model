import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AxalError, compileSchema, digestOf, nowUtc, scanValue, type Clock } from '#shared';
import type { Observation, Scenario } from './scenarios.ts';

/** What a scenario must measure. A value that is missing is a gap, not a zero. */
export type Measure = 'haltMs' | 'restoreMs' | 'lostRecords';
export type Manifest = { manifestVersion: '1.0.0'; id: string; scope: string; targets: { state: 'owner_decision_pending' | 'approved'; haltMs: number | null; restoreMs: number | null; maxLostRecords: number | null }; scenarios: { id: string; expected: string; authority: string; measures: Measure[] }[] };
export type Result = Observation & { id: string; status: 'passed' | 'failed'; startedAt: string };
export type RunRecord = {
  recordVersion: '1.0.0'; manifestId: string; manifestDigest: string; sourceCommit: string; cleanTree: boolean; operator: string; node: string; platform: string;
  startedAt: string; finishedAt: string; results: Result[]; digest: string;
};
export const readManifest = (): Manifest => JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8')) as Manifest;
/** Covers what is expected, not when the targets were approved, so approving targets does not void a run. */
export const manifestDigest = (m: Manifest): string => digestOf({ id: m.id, scope: m.scope, scenarios: m.scenarios });

const text = (maxLength: number, pattern = '^[^\\n]+$') => ({ type: 'string', minLength: 1, maxLength, pattern });
const amount = { type: ['number', 'null'], minimum: 0 };
const strict = (properties: Record<string, unknown>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const DIGEST = text(71, '^sha256:[0-9a-f]{64}$');
const check = compileSchema(strict({
  recordVersion: { const: '1.0.0' }, manifestId: text(64, '^[a-z0-9-]+$'), manifestDigest: DIGEST, sourceCommit: text(40, '^[0-9a-f]{40}$'), cleanTree: { type: 'boolean' },
  operator: { ...text(40, '^[a-z0-9-]+$'), description: 'A role label. Never a name or an address.' }, node: text(20), platform: text(40), startedAt: text(24), finishedAt: text(24),
  results: { type: 'array', minItems: 1, maxItems: 100, items: strict({ id: text(64, '^[a-z0-9-]+$'), status: { enum: ['passed', 'failed'] }, startedAt: text(24), observed: text(500), haltMs: amount, restoreMs: amount, lostRecords: amount, remainingRisk: text(500) }) }, digest: DIGEST,
}));

/** Runs every scenario in its own empty folder. A failure is recorded and the rest still run. */
export async function runDrills(scenarios: Readonly<Record<string, Scenario>>, manifest: Manifest, by: { operator: string; sourceCommit: string; cleanTree: boolean; clock: Clock; onError?: (id: string, error: unknown) => void }): Promise<RunRecord> {
  const startedAt = nowUtc(by.clock);
  const results: Result[] = [];
  for (const { id } of manifest.scenarios) {
    const at = nowUtc(by.clock);
    const dir = mkdtempSync(join(tmpdir(), 'axal-drill-'));
    try {
      const work = scenarios[id];
      if (!work) throw new AxalError('NOT_FOUND', 'this scenario has no drill');
      results.push({ id, status: 'passed', startedAt: at, ...(await work(dir)) });
    } catch (error) {
      by.onError?.(id, error);
      // Messages can hold local paths, so the record keeps only the kind of error.
      results.push({ id, status: 'failed', startedAt: at, observed: `Failed: ${error instanceof AxalError ? error.code : error instanceof Error ? error.name : 'unknown'}`, haltMs: null, restoreMs: null, lostRecords: null, remainingRisk: 'Not shown to work' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  const draft = { recordVersion: '1.0.0' as const, manifestId: manifest.id, manifestDigest: manifestDigest(manifest), sourceCommit: by.sourceCommit, cleanTree: by.cleanTree, operator: by.operator, node: process.version, platform: `${process.platform}-${process.arch}`, startedAt, finishedAt: nowUtc(by.clock), results };
  return readRecord({ ...draft, digest: digestOf(draft) });
}

export function readRecord(value: unknown): RunRecord {
  const issues = [...check(value), ...scanValue(value)];
  if (issues.length) throw new AxalError('RECORD_INVALID', issues.map((i) => `${i.path} ${i.message}`).join('; '));
  const record = value as RunRecord;
  if (new Set(record.results.map((r) => r.id)).size !== record.results.length) throw new AxalError('RECORD_INVALID', 'a scenario has two results');
  const { digest, ...rest } = record;
  if (digestOf(rest) !== digest) throw new AxalError('DIGEST_MISMATCH', 'the run record was changed');
  return record;
}

/** What still blocks operational signoff. An empty list is necessary, not sufficient: a person signs. */
export function blockers(manifest: Manifest, records: readonly RunRecord[]): string[] {
  const out: string[] = [];
  const digest = manifestDigest(manifest);
  const current = records.filter((r) => r.manifestDigest === digest);
  if (current.length < records.length) out.push('A run record is for another manifest.');
  if (new Set(current.map((r) => r.operator)).size < 2) out.push('Two operators have not both run this manifest.');
  if (new Set(current.map((r) => r.sourceCommit)).size > 1) out.push('The runs used different commits.');
  if (current.some((r) => !r.cleanTree)) out.push('A run used uncommitted changes.');
  for (const r of current) for (const s of manifest.scenarios) {
    const found = r.results.filter((x) => x.id === s.id);
    if (found.length !== 1 || found[0]?.status !== 'passed') out.push(`${r.operator}: ${s.id} did not pass.`);
    else for (const m of s.measures) if (found[0][m] === null) out.push(`${r.operator}: ${s.id} did not measure ${m}.`);
  }
  const { targets } = manifest;
  if (targets.state !== 'approved' || targets.haltMs === null || targets.restoreMs === null || targets.maxLostRecords === null) out.push('Recovery targets: owner decision pending.');
  else for (const r of current) for (const x of r.results) if ((x.haltMs ?? 0) > targets.haltMs || (x.restoreMs ?? 0) > targets.restoreMs || (x.lostRecords ?? 0) > targets.maxLostRecords) out.push(`${r.operator}: ${x.id} missed a target.`);
  return out;
}
