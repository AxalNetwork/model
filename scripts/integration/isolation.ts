import { globSync } from 'node:fs';

const adapter = 'adapters/local/test/confine.test.ts';
const groups = {
  'src/sandbox/**/*.test.ts': [
    'src/sandbox/isolation.test.ts',
    'src/sandbox/judge-programs.test.ts',
    'src/sandbox/judge.test.ts',
    'src/sandbox/judges-agree.test.ts',
    'src/sandbox/lifecycle.test.ts',
    'src/sandbox/tests.test.ts',
    'src/sandbox/workspace.test.ts',
  ],
  'src/github/handoff/**/*.test.ts': [
    'src/github/handoff/end-to-end.test.ts',
    'src/github/handoff/handoff.test.ts',
    'src/github/handoff/judgment.test.ts',
    'src/github/handoff/product.test.ts',
    'src/github/handoff/replay.test.ts',
  ],
  'src/runner/**/*.test.ts': [
    'src/runner/test/attacks.test.ts',
    'src/runner/test/attest.test.ts',
    'src/runner/test/checks.test.ts',
    'src/runner/test/fixtures.test.ts',
    'src/runner/test/hostile.test.ts',
    'src/runner/test/judge.test.ts',
    'src/runner/test/real-case.test.ts',
    'src/runner/test/reports.test.ts',
    'src/runner/test/session.test.ts',
    'src/runner/test/trial.test.ts',
  ],
  'adapters/local/**/confine*.test.ts': [adapter],
};
const cases = [
  'nothing gets out',
  'a computer without the confinement, or with a hole in it, is noticed',
  'paths that would open too much are refused',
  'the rules for a Mac name exactly the given paths, and a quotation mark ends no rule',
  'a program is known with every link on the way to it',
  'a model process has its files and nothing else, and ends completely',
  'a confined model that is busy ends when its program is killed',
  'the command takes the place of the runtime, passes signals on and gives no variables',
  'the settings can ask for it',
].map((name) => ({ file: adapter, name }));

/** CI and the stack rehearsal use the same inventory. Changes to required files need review here. */
export function isolationInventory(cwd: string) {
  const required = Object.values(groups).flat().sort();
  const files = Object.keys(groups).flatMap((glob) => globSync(glob, { cwd, exclude: (file) => file === 'node_modules' })).sort();
  return { files, required, cases, inventoryChanged: files.length !== required.length || files.some((file, i) => file !== required[i]) };
}
