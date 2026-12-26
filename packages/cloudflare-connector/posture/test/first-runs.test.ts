/** The first blind results stay as they were. What they missed is a regression test now, and no measurement. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { sha256 } from '#shared';
import { checkPosture } from '../index.ts';
import { apply, baseOf, load } from '../../testing/posture-grade.ts';

const text = (name: string): string => readFileSync(new URL(`../cases/${name}`, import.meta.url), 'utf8');
const FROZEN: Record<string, string> = {
  'base.json': 'sha256:e0288c8dde5337780633b9977fd837f39acee7e3b8048bdc0f0c3f93c1c70685',
  'blind-1.json': 'sha256:3a15dacfdf8f00a9e9c4d02580dc8aab4d579799911b6fb9598d3c7da053d579',
  'blind-1-good.json': 'sha256:46d6b09fa1cf10f0b3bd68f8a915411ad94a534bb39e79eaf92f0a4b1f52d0d7',
  'blind-1-first-run.txt': 'sha256:d06e5070f38a7fc1b475813f4f15db794eda9b851a0710e3b5c33f1e3914a830',
  'blind-2.json': 'sha256:5152ff5ea3ec0f50c3b18b9ab2ef32c7d2e7efadc3f1ec3fd01d7e2aeafc8bc8',
  'blind-2-good.json': 'sha256:45cad88b37145d33a4c51bd34510b6e2a371a47dffcfad0dd2aeb2d28d91800e',
  'blind-2-first-run.txt': 'sha256:4b3110fef455cb241006a1aecf13582e292ae17a6d917c79b416ca4999e16b10',
  'base-3.json': 'sha256:741e775061f057f464f90985d8304050dafea75f1e72302980d640dbf9abd9cb',
  'blind-3.json': 'sha256:b521df0926fc86fd3c089d091e28a87d037940996b138128a433d712ad7120cd',
  'blind-3-good.json': 'sha256:9cdb97f82bcdd5493ace7acdb4044f28a59532e3c5eeb897e633bc6359f023b1',
  'blind-3-first-run.txt': 'sha256:d3bc17d100eb2ef7e87c6974ad0ba55c54d721c4d76127fe891da83e599806c8',
};
/** The author of the checks disputes this label. It stays a miss. */
const DISPUTED = 'events-04';

test('the cases, the labels and the first scores have not been edited', () => { for (const [name, digest] of Object.entries(FROZEN)) assert.equal(sha256(text(name)), digest, name); });

type Miss = { kind: string; control: string; id: string };
const missesOf = (set: string): Miss[] => text(`${set}-first-run.txt`).split('\n').flatMap((l) => { const m = /^(missed|false_alarm|should_be_unknown|unknown_but_answerable)\s+(\S+)\s+(\S+)/.exec(l); return m ? [{ kind: m[1] ?? '', control: m[2] ?? '', id: m[3] ?? '' }] : []; });
for (const [set, count] of [['blind-1', 13], ['blind-2', 12], ['blind-3', 7]] as const) test(`every mistake of the first run of ${set} stays repaired`, () => {
  const misses = missesOf(set); assert.equal(misses.length, count);
  const { bad, good } = load(set); const cases = new Map([...bad, ...good].map((c) => [c.id, c]));
  for (const m of misses.filter((x) => x.id !== DISPUTED)) {
    const c = cases.get(m.id); assert.ok(c, m.id); const { capture, baseline } = apply(c.edits, baseOf(set));
    const want = c.expect.violated.includes(m.control) ? 'violated' : c.expect.unknown.includes(m.control) ? 'unknown' : null;
    const got = checkPosture(capture, baseline).results.find((r) => r.control === m.control)?.state;
    if (want === null) assert.ok(got === 'passed' || got === 'excepted', `${m.id} ${m.control} is ${got}`); else assert.equal(got, want, `${m.id} ${m.control}`);
  }
});
