/** Compiles every schema under contracts/ and checks that each kind is covered. Offline. */
import { globSync, readFileSync } from 'node:fs';
import { compileSchema, CONTRACT_KINDS, CONTRACT_FILES } from '../src/shared/index.ts';

const root = new URL('../', import.meta.url);
const names = globSync('contracts/**/*.schema.json', { cwd: root }).sort();
let failed = false;
for (const name of names) {
  if (name.endsWith('v1/common.schema.json')) continue; // compiled as part of every other schema
  try {
    compileSchema(JSON.parse(readFileSync(new URL(name, root), 'utf8')) as object);
  } catch (error) { failed = true; console.error(`${name}: ${error instanceof Error ? error.message : 'does not compile'}`); }
}
for (const kind of CONTRACT_KINDS) if (!names.includes(`contracts/v1/${CONTRACT_FILES[kind]}.schema.json`)) { failed = true; console.error(`no schema for ${kind}`); }
console.log(`${names.length} schemas compile`);
if (failed) process.exit(1);
