import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { modeOf, underLaxUmask } from '../../intake/test/private-folder.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
/** The commands exactly as the guide prints them, so that the guide cannot drift from the code. */
function printed(): string[] {
  const doc = readFileSync(join(ROOT, 'docs/intake/EXPORTS.md'), 'utf8'), part = doc.slice(doc.indexOf('<!-- practice:begin'), doc.indexOf('<!-- practice:end -->'));
  return [...part.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((m) => m[1]!.trim().split('\n'));
}

test('the practice run in the guide does what the guide says, command by command', () => underLaxUmask(() => {
  const home = mkdtempSync(join(tmpdir(), 'practice-')), dir = join(home, 'p');
  try {
    const run = printed().map((line) => {
      const [program, ...args] = [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!.replace('~/axal-practice', dir));
      assert.equal(program, 'node', line);
      const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { cwd: ROOT, encoding: 'utf8' });
      return { line, status: r.status, out: r.stdout, err: r.stderr };
    });
    assert.deepEqual(run.map((r) => r.status), [0, 0, 0, 0, 3, 0, 0, 0, 0, 3, 0], run.map((r) => r.err).join(''));
    const sync = (i: number) => (JSON.parse(run[i]!.out) as { register: { quarantineReasons: object }; sync: { added: number; replaced: number; unchanged: number; removed: number; withdrawn: { sources: number; remaining: number } } });
    assert.equal(JSON.parse(run[1]!.out).counts.resourceByDisposition.exact_match, 3);
    assert.deepEqual([sync(2).sync.added, Object.values(sync(2).register.quarantineReasons)], [2, [1]]);
    assert.match(run[3]!.out, /2\.1%[\s\S]*@ r1 /);
    assert.deepEqual([sync(6).sync.replaced, sync(6).sync.unchanged, sync(6).sync.removed], [1, 1, 0]);
    assert.match(run[7]!.out, /1\.9%[\s\S]*@ r2 /);
    assert.deepEqual([sync(10).sync.removed, sync(10).sync.withdrawn.sources, sync(10).sync.withdrawn.remaining, sync(10).sync.unchanged], [1, 1, 0, 1]);
    for (const i of [4, 9]) assert.match(run[i]!.out, /^No answer/);
    // What nobody approved, and what was withdrawn or replaced, is in no file but the export itself.
    for (const f of readdirSync(dir).filter((x) => x !== 'export')) for (const gone of ['88,000', '165 euros', '2.1%']) assert.ok(!readFileSync(join(dir, f)).includes(gone), `${f} holds ${gone}`);
    assert.deepEqual([modeOf(dir), ...readdirSync(dir).map((f) => modeOf(join(dir, f)))], [0o700, ...readdirSync(dir).map((f) => (f === 'export' ? 0o700 : 0o600))]);
    const again = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/retrieval/test/practice.ts', dir], { cwd: ROOT, encoding: 'utf8' });
    assert.notEqual(again.status, 0, 'an existing folder is not written over');
  } finally { rmSync(home, { recursive: true, force: true }); }
}));
