/** Keeps the threat model honest: every control names tests that exist, and the document matches the data. */
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

type Threat = { id: string; title: string; entry: string; control: string; detection: string; residual: string; controlOwner: string; recoveryOwner: string; drill: string; state: 'tested' | 'partial'; tests: string[] };
const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
const { threats } = JSON.parse(read('./threats.v1.json')) as { threats: Threat[] };

test('every threat has a control, a detection, a residual risk, owners, a drill and existing tests', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const source = globSync('{security,src}/**/*.test.ts', { cwd: root }).map((f) => readFileSync(`${root}/${f}`, 'utf8')).join('\n');
  const vectors = new Set((JSON.parse(read('../fixtures/policy/v1/vectors.json')) as { vectors: { name: string }[] }).vectors.map((v) => v.name));
  for (const t of threats) {
    for (const [field, value] of Object.entries(t)) assert.ok(value.length > 0, `${t.id} ${field}`);
    for (const name of t.tests) assert.ok(name.startsWith('vector: ') ? vectors.has(name.slice(8)) : source.includes(`test('${name}'`), `${t.id} names a test that does not exist: ${name}`);
  }
  assert.equal(new Set(threats.map((t) => t.id)).size, threats.length);
});

test('the document shows every threat exactly as the data has it', () => {
  const document = read('./THREAT-MODEL.md');
  for (const t of threats) assert.ok(document.includes(`### ${t.id} ${t.title}\n\n- **How:** ${t.entry}\n- **Control:** ${t.control}\n- **Detection:** ${t.detection}\n- **Residual risk:** ${t.residual}\n- **Owners:** control ${t.controlOwner}; recovery ${t.recoveryOwner}\n- **Drill:** ${t.drill}\n- **State:** ${t.state}\n`), t.id);
  assert.equal(document.match(/^### T\d+ /gm)?.length, threats.length);
});
