import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { corpus, decide, reader, withdraw } from './corpus.ts';

const CLI = fileURLToPath(new URL('../cli.ts', import.meta.url));

test('index a commit, ask, then withdraw the repository', () => {
  const dir = mkdtempSync(join(tmpdir(), 'retrieval-cli-')), repo = join(dir, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(repo, 'src/session.ts'), corpus.documents.find((d) => d.id === 'src/session.ts')!.text);
  git('add', '.'); git('commit', '-qm', 'x');
  const commit = git('rev-parse', 'HEAD');
  // An uncommitted edit must not be read.
  writeFileSync(join(repo, 'src/session.ts'), 'export const SESSION_TTL_MINUTES = 999;\n');
  const access = join(dir, 'access.json');
  const save = (revocations: unknown[]) => writeFileSync(access, JSON.stringify({ reader, decisions: decide('src_repo', commit), revocations, repositoryKey: 'src_repo' }));
  const run = (...a: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...a, '--db', join(dir, 'e.db'), '--access', access, '--commit', commit, '--now', corpus.now], { encoding: 'utf8' });
  save([]);
  assert.deepEqual(JSON.parse(run('index-code', '--repo', repo, '--match', '\\.ts$').stdout), { files: 1, chunks: 2 });
  const a = run('ask', 'What is SESSION_TTL_MINUTES?');
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /SESSION_TTL_MINUTES = 45/);
  assert.match(a.stdout, new RegExp(`src/session\\.ts @ ${commit.slice(0, 12)} L`));
  save(withdraw([], 'src_repo'));
  const b = run('ask', 'What is SESSION_TTL_MINUTES?');
  assert.deepEqual([b.status, b.stdout.trim()], [3, 'No answer: insufficient_authorized_evidence']);
});
