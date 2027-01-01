/** Runs the required isolation inventory and reports test evidence for the checked-out CI head. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolationInventory } from './integration/isolation.ts';
import { judgeTests, readLines } from './integration/results.ts';

const cwd = fileURLToPath(new URL('../', import.meta.url)), expected = isolationInventory(cwd);
const platform = { os: process.platform, arch: process.arch, node: process.version };
const head = process.argv[2];
const emit = (evidence: object): void => console.log(JSON.stringify({ head, platform, required: expected.required, requiredCases: expected.cases, ...evidence }));

if (process.platform !== 'linux' || !head || !/^[0-9a-f]{40}$/.test(head) || spawnSync('python3', ['--version']).status !== 0 || expected.inventoryChanged) {
  emit({ state: 'unavailable', reason: expected.inventoryChanged ? 'TEST_INVENTORY_CHANGED' : 'PREREQUISITE_MISSING' });
  process.exitCode = 1;
} else {
  const dir = mkdtempSync(join(tmpdir(), 'axal-ci-results-')), path = join(dir, 'tests.jsonl');
  try {
    const reporter = fileURLToPath(new URL('./integration/reporter.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [
      '--disable-warning=ExperimentalWarning', '--import', './test/support/offline.ts', '--test',
      '--test-reporter=tap', '--test-reporter-destination=stdout',
      `--test-reporter=${reporter}`, `--test-reporter-destination=${path}`, ...expected.files,
    ], { cwd, stdio: 'inherit', env: { ...process.env, AXAL_REQUIRE_SANDBOX: '1', AXAL_REQUIRE_PYTHON: '1' } });
    let rows: ReturnType<typeof readLines> = [];
    try { rows = readLines(readFileSync(path, 'utf8')); } catch { /* Missing or invalid terminal evidence fails below. */ }
    const evidence = judgeTests(result.status ?? 1, rows, expected);
    emit(evidence);
    process.exitCode = evidence.state === 'passed' ? 0 : result.status || 1;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
