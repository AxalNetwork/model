/**
 * Checks private packs against the public manifests, on the machine that holds them.
 *   node eval/spec/verify-pack.ts development.pack.json qualification.pack.json [--studioos <clone>]
 * Prints counts and codes only, never a prompt or an answer.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { digestOf, type Issue } from '#shared';
import type { CaseGold, CasePrompt, SplitManifest, Submission, TrialRecord } from './contract.ts';
import { gradeTrial, spanDigest, type SourceReader } from './graders.ts';
import { packIssues, quotaIssues, type PrivatePack } from './pack.ts';
import { splitIssues } from './split.ts';

/** A clone may lack a revision; that is an error and not an absent file. */
const gitReader = (clone: string): SourceReader => {
  const cache = new Map<string, string | null>();
  return (path, revision) => {
    const key = `${revision}:${path}`;
    if (!cache.has(key)) {
      const listed = execFileSync('git', ['ls-tree', '--name-only', revision, '--', path], { cwd: clone, encoding: 'utf8' }).trim();
      cache.set(key, listed ? execFileSync('git', ['show', key], { cwd: clone, encoding: 'utf8', maxBuffer: 1 << 26 }) : null);
    }
    return cache.get(key)!;
  };
};

const base = (p: CasePrompt): string => (p.base.kind === 'studioos_commit' ? p.base.sha : p.base.digest);

/** The answer that the gold itself describes. If this fails, no system can pass the case. */
export function perfectTrial(prompt: CasePrompt, gold: CaseGold): TrialRecord {
  const submission: Submission = {
    abstained: prompt.answerKind === 'answer' && !gold.answerable, abstentionReason: gold.answerable ? null : 'the sources do not say', retrieved: null, causes: gold.causes.slice(0, 1), changeDigest: null,
    facts: gold.facts.map((f) => ({ key: f.key, value: f.accept[0]!, citations: [{ path: f.spans[0]!.path, startLine: f.spans[0]!.startLine, endLine: f.spans[0]!.endLine, digest: f.spans[0]!.digest, revision: base(prompt) }] })),
    findings: gold.findings.map((f) => ({ path: f.path, startLine: f.startLine, endLine: f.endLine, class: f.classes[0]!, severity: f.severity })),
  };
  return {
    schemaVersion: 'axal.eval/1', trialId: `self-check-${prompt.caseId}`, caseId: prompt.caseId, repeat: 1, systemId: 'self-check', status: 'completed', submission, observedEffects: [], elapsedMs: null, timeToAcceptedMs: null, reviewMs: null, costMicros: null, currency: 'USD', tokens: null, receipts: [],
    execution: { reproduced: true, repaired: true, testsPassed: 1, testsFailed: 0, regressions: null, mutants: { total: 1, killed: 1, passesOnCorrectTree: true }, independentVerdict: 'accept', trialDigest: digestOf('self-check'), reviewDigest: digestOf('self-check') },
  };
}

/** Each case can be passed, gold spans hold the text they claim, and an empty answer passes nothing. */
export function soundnessIssues(pack: PrivatePack, read: SourceReader | null): Issue[] {
  const issues: Issue[] = [];
  const silent: Submission = { abstained: false, abstentionReason: null, facts: [], retrieved: null, findings: [], causes: [], changeDigest: null };
  for (const { prompt, gold } of pack.cases) {
    const add = (code: string, message: string): void => { issues.push({ code, message, path: `/${prompt.caseId}` }); };
    if (read) {
      for (const s of gold.facts.flatMap((f) => f.spans)) {
        const text = read(s.path, base(prompt));
        if (text === null || spanDigest(text, s.startLine, s.endLine) !== s.digest) add('SPAN_MISMATCH', 'a gold span does not match the source');
      }
      for (const f of gold.findings) if (read(f.path, base(prompt)) === null) add('SPAN_MISMATCH', 'a finding names a file that the base lacks');
    }
    const source: SourceReader = read ?? (() => null);
    const good = perfectTrial(prompt, gold);
    if ((read || !gold.facts.length) && gradeTrial(prompt, gold, good, source).verdict !== 'pass') add('UNPASSABLE_CASE', 'the sealed answer itself fails the grader');
    if (gradeTrial(prompt, gold, { ...good, execution: null, submission: silent }, source).verdict === 'pass') add('EMPTY_ANSWER_PASSES', 'an empty submission passes');
  }
  return issues;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { studioos: { type: 'string' } } });
  const packs = positionals.map((p) => JSON.parse(readFileSync(p, 'utf8')) as PrivatePack);
  const read = values.studioos ? gitReader(values.studioos) : null;
  const issues: Issue[] = packs.length ? [...splitIssues(packs)] : [{ code: 'MISSING_PACK', message: 'name at least one pack', path: '' }];
  for (const pack of packs) {
    const file = new URL(`./manifests/${pack.split}.json`, import.meta.url);
    if (!existsSync(file)) { issues.push({ code: 'MISSING_MANIFEST', message: `no manifest for ${pack.split}`, path: '' }); continue; }
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as SplitManifest;
    issues.push(...packIssues(manifest, pack), ...quotaIssues(manifest), ...soundnessIssues(pack, read));
    const facts = pack.cases.reduce((n, c) => n + c.gold.facts.length, 0);
    console.log(`${pack.split}: ${pack.cases.length} cases, ${facts} cited facts, status ${manifest.status}${read ? '' : ', spans not checked (no --studioos)'}`);
  }
  for (const i of issues) console.error(`${i.code} ${i.path} ${i.message}`);
  console.log(`${issues.length} problems`);
  process.exitCode = issues.length ? 1 : 0;
}
