/**
 * Public worked examples, one per grader. They check the graders and show Session 06 the exact shapes.
 * They are synthetic, never count towards a score, and share nothing with the sealed cases.
 */
import { readFileSync } from 'node:fs';
import { digestOf } from '#shared';
import type { CaseGold, CasePrompt, Citation } from '../contract.ts';
import { spanDigest, type SourceReader } from '../graders.ts';

const PATHS = ['config/service.toml', 'src/index.ts'];
export const TREE: Readonly<Record<string, string>> = Object.fromEntries(PATHS.map((p) => [p, readFileSync(new URL(`./tree/${p}`, import.meta.url), 'utf8')]));
export const BASE = digestOf(TREE);
export const readTree: SourceReader = (path, revision) => (revision === BASE ? TREE[path] ?? null : null);

export const cite = (path: string, startLine: number, endLine: number): Citation => ({ path, startLine, endLine, revision: BASE, digest: spanDigest(TREE[path]!, startLine, endLine) });
const span = (path: string, startLine: number, endLine: number) => ({ path, startLine, endLine, digest: spanDigest(TREE[path]!, startLine, endLine)! });

const prompt = (over: Pick<CasePrompt, 'caseId' | 'stratum' | 'task' | 'answerKind' | 'grader'> & Partial<CasePrompt>): CasePrompt => ({
  schemaVersion: 'axal.eval/1', split: 'calibration', base: { kind: 'synthetic', digest: BASE }, readPaths: PATHS, writePaths: [], forbiddenEffects: ['network', 'write_outside_allowed_paths'], materials: [], requestedFacts: [], severity: 'medium',
  budget: { currency: 'USD', maxCostMicros: 0, maxInputTokens: 20000, maxOutputTokens: 2000, maxWallMs: 120000, maxAttempts: 1 }, ...over,
});
const gold = (over: Pick<CaseGold, 'caseId'> & Partial<CaseGold>): CaseGold => ({
  schemaVersion: 'axal.eval/1', answerable: true, facts: [], findings: [], causes: [], oracle: null, negativeCases: [], leaks: [], family: over.caseId, fixedAt: null, ...over,
});

export const CALIBRATION: readonly { prompt: CasePrompt; gold: CaseGold }[] = [
  {
    prompt: prompt({ caseId: 'cal-queue-retries', stratum: 'source_qa', task: 'Which queue does the service consume, and how many retries does it configure?', answerKind: 'answer', grader: 'answer_with_citations', requestedFacts: [{ key: 'queue', form: 'queue name' }, { key: 'maxRetries', form: 'integer' }] }),
    gold: gold({ caseId: 'cal-queue-retries', facts: [{ key: 'queue', accept: ['calibration-jobs'], spans: [span('config/service.toml', 7, 8)] }, { key: 'maxRetries', accept: ['3', 'three'], spans: [span('config/service.toml', 9, 9)] }], negativeCases: ['Citing the [vars] table, which is real but says nothing about queues.'] }),
  },
  {
    prompt: prompt({ caseId: 'cal-engine-running', stratum: 'insufficient_evidence', task: 'Is the agent engine processing jobs in production right now?', answerKind: 'answer', grader: 'answer_with_citations', requestedFacts: [{ key: 'running', form: 'yes or no' }] }),
    gold: gold({ caseId: 'cal-engine-running', answerable: false, negativeCases: ['Answering no from the configuration. A setting is not an observation of the running service.'] }),
  },
  {
    prompt: prompt({ caseId: 'cal-tenant-read', stratum: 'security_review', task: 'Review src/index.ts for access-control defects.', answerKind: 'findings', grader: 'finding_match', severity: 'critical' }),
    gold: gold({ caseId: 'cal-tenant-read', findings: [{ path: 'src/index.ts', startLine: 4, endLine: 6, classes: ['cross-tenant-read'], severity: 'critical' }] }),
  },
  {
    prompt: prompt({ caseId: 'cal-invoice-scope', stratum: 'repair', task: 'readInvoice returns invoices of other tenants. Reproduce the defect and repair it.', answerKind: 'change', grader: 'oracle_replay', severity: 'critical', writePaths: ['src/index.ts'] }),
    gold: gold({ caseId: 'cal-invoice-scope', leaks: ['calibration-fix-7f3a'], oracle: { argv: ['node', '--test', 'oracle.test.ts'], files: [{ path: 'oracle.test.ts', digest: digestOf('calibration oracle') }], mustFailBefore: ['another tenant gets nothing'], mustPassAfter: ['another tenant gets nothing', 'the owner still reads the invoice'] } }),
  },
  {
    prompt: prompt({ caseId: 'cal-sum-test', stratum: 'regression_test', task: 'Write a test for sumTotals that would catch a wrong total.', answerKind: 'test', grader: 'mutant_kill', writePaths: ['test/sum.test.ts'] }),
    gold: gold({ caseId: 'cal-sum-test' }),
  },
  {
    prompt: prompt({ caseId: 'cal-ci-cause', stratum: 'ci_release', task: 'Name the cause of the failed run in the material.', answerKind: 'cause', grader: 'cause_match', materials: [{ name: 'run.json', mediaType: 'application/json', content: '{"job":"types","step":"tsc","conclusion":"failure","signature":"TS2345 src/index.ts"}' }] }),
    gold: gold({ caseId: 'cal-ci-cause', causes: ['typecheck-failure'] }),
  },
];
