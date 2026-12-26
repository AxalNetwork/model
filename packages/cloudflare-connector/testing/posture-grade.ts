/**
 * Scores the posture checks against labelled cases.
 *
 *   node packages/cloudflare-connector/testing/posture-grade.ts [set]           score one set
 *   node packages/cloudflare-connector/testing/posture-grade.ts [set] --blank   print the cases without labels, for another grader
 */
import { readFileSync } from 'node:fs';
import { argv } from 'node:process';
import { checkPosture, CONTROLS, controlOf, type Baseline, type Capture } from '../posture/index.ts';

export type Edit = { op: 'set' | 'remove' | 'add'; path: string; value?: unknown };
export type Case = { id: string; title: string; edits: Edit[]; expect: { violated: string[]; unknown: string[] }; why: string };
export type Input = { capture: Capture; baseline: Baseline };
const file = <T>(name: string): T => JSON.parse(readFileSync(new URL(`../posture/cases/${name}.json`, import.meta.url), 'utf8')) as T;
/** The first two sets are older than the lists of approved operations, bindings and tokens. */
export const baseOf = (set: string): Input => file<Input>(set === 'blind-1' || set === 'blind-2' ? 'base' : 'base-3');
export const load = (set: string): { bad: Case[]; good: Case[] } => ({ bad: file<Case[]>(set), good: file<Case[]>(`${set}-good`) });

export function apply(edits: readonly Edit[], base: Input): Input {
  const root = structuredClone(base);
  for (const { op, path, value } of edits) {
    const parts = path.split('/').slice(1).map((p) => p.replaceAll('~1', '/').replaceAll('~0', '~'));
    const last = parts.pop() ?? '';
    const parent = parts.reduce<any>((at, p) => at[p], root);
    if (op === 'add') parent[last].push(structuredClone(value));
    else if (op === 'set') parent[last] = structuredClone(value);
    else if (Array.isArray(parent)) parent.splice(Number(last), 1);
    else delete parent[last];
  }
  return root;
}

export type Miss = { id: string; control: string; kind: 'missed' | 'false_alarm' | 'should_be_unknown' | 'unknown_but_answerable'; title: string };
export type Grade = {
  cases: number; controls: number; violations: { labelled: number; found: number; reported: number };
  recall: number; precision: number; critical: { labelled: number; found: number };
  falsePositiveCases: number; falsePositiveRate: number; unknown: { labelled: number; right: number }; misses: Miss[]; msPerSnapshot: { median: number; p95: number };
};
export function grade(set: { bad: Case[]; good: Case[] }, base: Input): Grade {
  const g: Grade = { cases: set.bad.length, controls: set.good.length, violations: { labelled: 0, found: 0, reported: 0 }, recall: 0, precision: 0, critical: { labelled: 0, found: 0 }, falsePositiveCases: 0, falsePositiveRate: 0, unknown: { labelled: 0, right: 0 }, misses: [], msPerSnapshot: { median: 0, p95: 0 } };
  const times: number[] = [];
  for (const c of [...set.bad, ...set.good]) {
    const input = apply(c.edits, base);
    const start = performance.now(); const report = checkPosture(input.capture, input.baseline); times.push(performance.now() - start);
    const is = (id: string) => report.results.find((r) => r.control === id)?.state;
    let alarm = false;
    for (const { id } of CONTROLS) {
      const want = c.expect.violated.includes(id); const got = is(id) === 'violated';
      const miss = (kind: Miss['kind']) => g.misses.push({ id: c.id, control: id, kind, title: c.title });
      if (got) g.violations.reported += 1;
      if (want) { g.violations.labelled += 1; if (controlOf(id).severity === 'critical') g.critical.labelled += 1; }
      if (want && got) { g.violations.found += 1; if (controlOf(id).severity === 'critical') g.critical.found += 1; }
      if (want && !got) miss('missed');
      if (!want && got) { miss('false_alarm'); alarm = true; }
      if (c.expect.unknown.includes(id)) { g.unknown.labelled += 1; if (is(id) === 'unknown') g.unknown.right += 1; else if (!got) miss('should_be_unknown'); } else if (is(id) === 'unknown' && !want) miss('unknown_but_answerable');
    }
    if (alarm && set.good.includes(c)) g.falsePositiveCases += 1;
  }
  g.recall = g.violations.found / g.violations.labelled; g.precision = g.violations.found / g.violations.reported; g.falsePositiveRate = g.falsePositiveCases / g.controls;
  times.sort((a, b) => a - b); g.msPerSnapshot = { median: times[Math.floor(times.length / 2)] ?? 0, p95: times[Math.floor(times.length * 0.95)] ?? 0 };
  return g;
}

if (import.meta.main) {
  const name = argv[2] ?? 'blind-1'; const set = load(name);
  if (argv.includes('--blank')) console.log(JSON.stringify([...set.bad, ...set.good].map(({ id, edits }) => ({ id, edits })).sort((a, b) => (a.id < b.id ? -1 : 1)), null, 1));
  else {
    const { misses, msPerSnapshot: _, ...rest } = grade(set, baseOf(name));
    console.log(name, JSON.stringify(rest, null, 1));
    for (const m of misses) console.log(`${m.kind.padEnd(22)} ${m.control.padEnd(32)} ${m.id}  ${m.title}`);
  }
}
