/**
 * Qualification of the posture checks on cases that their author has never seen. See docs/posture-qualification.md.
 *
 *   node packages/cloudflare-connector/testing/posture-qualify.ts seal <package.json>              digest to publish before the first run
 *   node packages/cloudflare-connector/testing/posture-qualify.ts score <package.json> <sha256:…>  score once, against that digest
 *
 * The package stays with the grader. Its cases and labels never enter this repository.
 */
import { readFileSync } from 'node:fs';
import { argv } from 'node:process';
import { digestOf, parseUtc } from '#shared';
import { checkPosture, CONTROLS, controlOf } from '../posture/index.ts';
import { apply, baseOf, type Edit, type Input } from './posture-grade.ts';

type Label = { by: string; at: string; violated: string[]; unknown: string[] };
export type QualificationCase = { id: string; edits: Edit[]; labels: Label[]; /** Needed when two labels differ. A case without one is left out of the score and counted. */ ruling?: Label };
export type QualificationPackage = {
  schemaVersion: 'axal.cloudflare.posture-qualification/1'; set: string;
  /** Who labelled. `kind` is what the person states. The issue decides whether it is accepted. */
  graders: { id: string; kind: 'human' | 'model'; wroteChecks: boolean; sawChecks: boolean; sawEarlierSets: boolean }[];
  sealedAt: string; base?: Input; cases: QualificationCase[];
};
export type Qualification = {
  set: string; sealed: string; codeDigest: string; cases: number; leftOut: string[]; labelled: { violations: number; critical: number; clean: number; unknown: number };
  recall: number; critical: { labelled: number; found: number }; falsePositiveRate: number; unknown: { labelled: number; right: number }; gateMet: boolean;
  /** Why the numbers cannot count as an independent grade. Empty only if nothing in the package speaks against it. */
  notIndependent: string[]; misses: { id: string; control: string; kind: 'missed' | 'false_alarm' | 'unknown_wrong' }[];
};
export const MINIMUM = { cases: 100, clean: 60, critical: 40, recall: 0.95, falsePositiveRate: 0.05 } as const;
/** The digest covers cases, labels and graders, so nothing can change after it is published. */
export const seal = (p: QualificationPackage): string => digestOf(p);
const same = (a: Label, b: Label): boolean => digestOf([[...a.violated].sort(), [...a.unknown].sort()]) === digestOf([[...b.violated].sort(), [...b.unknown].sort()]);

export function qualify(p: QualificationPackage, sealed: string, codeDigest: string, startedAt: string): Qualification {
  if (seal(p) !== sealed) throw new Error('SEAL_BROKEN: the package is not the one whose digest was published');
  if (new Set(p.cases.map((c) => c.id)).size !== p.cases.length) throw new Error('PACKAGE_INVALID: two cases have the same id');
  const known = new Set(CONTROLS.map((c) => c.id)); const graders = new Map(p.graders.map((g) => [g.id, g]));
  for (const c of p.cases) for (const l of [...c.labels, ...(c.ruling ? [c.ruling] : [])]) {
    if (!graders.has(l.by)) throw new Error(`PACKAGE_INVALID: ${c.id} has a label of somebody who is not a grader`);
    if ([...l.violated, ...l.unknown].some((id) => !known.has(id))) throw new Error(`PACKAGE_INVALID: ${c.id} names a control that does not exist`);
  }
  const why = new Set<string>();
  if (!(parseUtc(p.sealedAt) < parseUtc(startedAt))) why.add('SEALED_AFTER_START');
  for (const g of p.graders) { if (g.kind !== 'human') why.add('GRADER_IS_A_MODEL'); if (g.wroteChecks) why.add('GRADER_WROTE_THE_CHECKS'); if (g.sawChecks) why.add('GRADER_SAW_THE_CHECKS'); if (g.sawEarlierSets) why.add('GRADER_SAW_EARLIER_SETS'); }
  const q: Qualification = { set: p.set, sealed, codeDigest, cases: 0, leftOut: [], labelled: { violations: 0, critical: 0, clean: 0, unknown: 0 }, recall: 0, critical: { labelled: 0, found: 0 }, falsePositiveRate: 0, unknown: { labelled: 0, right: 0 }, gateMet: false, notIndependent: [], misses: [] };
  let found = 0; let alarms = 0;
  for (const c of p.cases) {
    const [first, second] = c.labels;
    if (!first || !second || first.by === second.by) { why.add('NOT_LABELLED_TWICE'); }
    if ([...c.labels, ...(c.ruling ? [c.ruling] : [])].some((l) => parseUtc(l.at) > parseUtc(p.sealedAt))) why.add('LABELLED_AFTER_SEAL');
    const agreed = first && c.labels.every((l) => same(l, first)) ? first : c.ruling;
    if (!agreed) { q.leftOut.push(c.id); continue; }
    q.cases += 1; const clean = agreed.violated.length === 0; if (clean) q.labelled.clean += 1;
    const input = apply(c.edits, p.base ?? baseOf(p.set)); const report = checkPosture(input.capture, input.baseline); let alarm = false;
    for (const { control, state } of report.results) {
      const critical = controlOf(control).severity === 'critical'; const want = agreed.violated.includes(control); const open = agreed.unknown.includes(control);
      if (want) { q.labelled.violations += 1; if (critical) { q.labelled.critical += 1; q.critical.labelled += 1; } if (state === 'violated') { found += 1; if (critical) q.critical.found += 1; } else q.misses.push({ id: c.id, control, kind: 'missed' }); }
      else if (state === 'violated') { alarm = true; q.misses.push({ id: c.id, control, kind: 'false_alarm' }); }
      if (open) { q.labelled.unknown += 1; q.unknown.labelled += 1; if (state === 'unknown') q.unknown.right += 1; }
      if (!want && open !== (state === 'unknown') && state !== 'violated') q.misses.push({ id: c.id, control, kind: 'unknown_wrong' });
    }
    if (alarm && clean) alarms += 1;
  }
  q.recall = q.labelled.violations === 0 ? 0 : found / q.labelled.violations; q.falsePositiveRate = q.labelled.clean === 0 ? 1 : alarms / q.labelled.clean;
  const enough = q.cases - q.labelled.clean >= MINIMUM.cases && q.labelled.clean >= MINIMUM.clean && q.critical.labelled >= MINIMUM.critical;
  // An answer of "safe" for something that could not be read is as bad as a missed violation.
  const safe = !q.misses.some((m) => m.kind === 'unknown_wrong' && p.cases.find((c) => c.id === m.id && (c.ruling ?? c.labels[0])?.unknown.includes(m.control)));
  q.gateMet = enough && safe && q.recall >= MINIMUM.recall && q.critical.found === q.critical.labelled && q.falsePositiveRate <= MINIMUM.falsePositiveRate;
  return { ...q, notIndependent: [...why].sort() };
}

if (import.meta.main) {
  const [, , command, path, digest] = argv;
  if ((command !== 'seal' && command !== 'score') || !path || (command === 'score' && !digest)) { console.error('usage: posture-qualify.ts seal <package.json> | score <package.json> <digest>'); process.exitCode = 2; } else {
    const p = JSON.parse(readFileSync(path, 'utf8')) as QualificationPackage;
    if (command === 'seal') console.log(seal(p));
    else {
      const code = digestOf(['checks', 'evaluate', 'expressions', 'controls'].map((f) => readFileSync(new URL(`../posture/${f}.ts`, import.meta.url), 'utf8')));
      const { misses, ...rest } = qualify(p, digest ?? '', code, new Date().toISOString());
      // Ids only. The cases themselves stay with the grader.
      console.log(JSON.stringify({ ...rest, misses: misses.length }, null, 1)); for (const m of misses) console.log(`${m.kind.padEnd(14)} ${m.control.padEnd(32)} ${m.id}`);
    }
  }
}
