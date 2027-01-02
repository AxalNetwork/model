import { performance } from 'node:perf_hooks';
import { digestOf, type Clock } from '#shared';
import {
  ProcessBackend, changeDigest, diffTrees, executionSubject, outcomeDigest, overlay, runTrial, treeDigest, treeOf,
  type ExecutionBackend, type TrialCase, type TrialManifest,
} from '../../../src/runner/index.ts';
import { oracles } from './oracles.ts';
import { families, subjects, type CaseId } from './subjects.ts';

const SUBJECT = 'src/component.mjs';
const ORACLE = 'test/contract.test.mjs';
const REPRODUCTION = 'reported behavior';
const PROTECTED = 'existing invariant';
const ids = Object.keys(subjects) as CaseId[];
const alternatives: Partial<Record<CaseId, string>> = {
  'd1-cursor-order': 'return db.prepare("SELECT id FROM items WHERE (score, id) > (?, ?) ORDER BY score, id").all(score, id).map((r) => r.id);',
  'security-grant-expiry': 'return active ? expires > now : false;',
};

function plan(id: CaseId, variant: 'reference' | 'mutant' | 'alternative') {
  const oracle = oracles[id];
  const [before, mutant, reference] = subjects[id];
  const source = (body: string) => treeOf([[SUBJECT, `export function run(${oracle.args}) { ${body} }\n`]]);
  const test = (name: string, body: string) => `test(${JSON.stringify(name)}, (t) => { ${oracle.setup ?? ''} ${body} });\n`;
  const base = source(before);
  const c: TrialCase = {
    id, base,
    oracle: treeOf([[ORACLE, [
      "import { deepStrictEqual as eq, doesNotThrow } from 'node:assert/strict';",
      "import { test } from 'node:test';",
      ...(oracle.setup ? ["import { DatabaseSync } from 'node:sqlite';"] : []),
      "import { run } from '../src/component.mjs';",
      test(REPRODUCTION, `${oracle.reproduce} ${oracle.controls}`),
      test(PROTECTED, oracle.invariant),
    ].join('\n')]]),
    oracleTests: { runner: 'node', files: [ORACLE], timeoutMs: 20_000 },
    neighborTests: null, checks: [], mustFailBefore: [REPRODUCTION], mustPassAfter: [REPRODUCTION, PROTECTED],
    writePaths: [SUBJECT], protectedPaths: ['test/'], migration: null, selectionGaps: [],
  };
  const alternative = alternatives[id];
  if (variant === 'alternative' && alternative === undefined) throw new Error('No alternative for this public case');
  const body = variant === 'reference' ? reference : variant === 'mutant' ? mutant : alternative!;
  const change = diffTrees(base, overlay(base, source(body)));
  return { c, change };
}

function observation(manifest: TrialManifest, elapsedMs: number) {
  const before = manifest.steps.find((step) => step.phase === 'before' && step.kind === 'oracle');
  const reproduced = manifest.verdict === 'repaired' || manifest.verdict === 'not_repaired' || manifest.verdict === 'regressed';
  return {
    verdict: manifest.verdict,
    outcome: outcomeDigest(manifest),
    durationMs: elapsedMs,
    reproduceMs: reproduced ? before?.result.durationMs ?? null : null,
    issueCodes: [...new Set(manifest.issues.map((issue) => issue.code))].sort(),
  };
}

/** Runs executable literals from this checked-out public pack. There is no input for a proposal or model output. */
export async function replayDevelopment(clock: Clock, backend: ExecutionBackend = new ProcessBackend({ clock }), cases: readonly CaseId[] = ids) {
  const run = async (id: CaseId, variant: Parameters<typeof plan>[1]) => {
    const { c, change } = plan(id, variant);
    const policy = { approvedSubjects: new Set([executionSubject(c.base, c.oracle, change)]), probe: null, authorizer: null };
    const start = performance.now();
    const manifest = await runTrial(c, change, { clock, backend, policy });
    return observation(manifest, Math.round(performance.now() - start));
  };
  const rows = [];
  for (const id of cases) {
    const { c, change } = plan(id, 'reference');
    const reference = await run(id, 'reference');
    const mutant = await run(id, 'mutant');
    const alternative = alternatives[id] === undefined ? null : await run(id, 'alternative');
    rows.push({ id, base: treeDigest(c.base), oracle: treeDigest(c.oracle), patch: changeDigest(change), reference, mutant, alternative });
  }
  const accepted = rows.filter((row) => row.reference.verdict === 'repaired');
  const metrics = {
    detected: rows.filter((row) => row.reference.reproduceMs !== null).length,
    referencesAccepted: accepted.length,
    plantedMutantsKilled: rows.filter((row) => row.mutant.verdict === 'not_repaired').length,
    falseFixes: rows.filter((row) => row.mutant.verdict === 'repaired').length,
    alternativesAccepted: rows.filter((row) => row.alternative?.verdict === 'repaired').length,
    reproductionMs: rows.flatMap((row) => row.reference.reproduceMs === null ? [] : [row.reference.reproduceMs]).sort((a, b) => a - b),
    localMsPerAcceptedReference: accepted.length ? Math.round(rows.reduce((sum, row) => sum + row.reference.durationMs, 0) / accepted.length) : null,
  };
  const body = {
    schemaVersion: 'axal.venture-repair-development/1',
    origin: 'public-synthetic', modelCredit: 0, qualification: 'NOT_RUN', realModel: 'NOT_RUN', costPerAcceptedModelChange: null,
    toolchain: backend.environment(), isolation: backend.isolation,
    families: Object.fromEntries(families.map((family) => [family, cases.filter((id) => id.startsWith(`${family}-`)).length])),
    rows, metrics,
  };
  return { ...body, digest: digestOf(body) };
}

if (import.meta.main) {
  if (process.argv.length !== 2) throw new Error('Usage: node eval/engineering/venture-platform/benchmark.ts');
  const report = await replayDevelopment({ nowMs: () => performance.timeOrigin + performance.now() });
  console.log(JSON.stringify(report, null, 2));
  if (report.metrics.referencesAccepted !== ids.length || report.metrics.plantedMutantsKilled !== ids.length ||
      report.rows.some((row) => row.alternative !== null && row.alternative.verdict !== 'repaired')) process.exitCode = 1;
}
