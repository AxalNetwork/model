import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../../intake/index.ts';
import { gatewayDriver, localModelsDriver, openAdapters, OverlapReranker, readRegistry, TrigramEmbedder, type AdapterEntry } from '../index.ts';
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

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'retrieval-cli-')), repo = join(dir, 'repo'), access = join(dir, 'access.json'), commit = 'a'.repeat(40);
  mkdirSync(join(repo, '.git'), { recursive: true }); mkdirSync(join(dir, 'index'));
  const good = { reader, decisions: decide('src_repo', commit), revocations: [], repositoryKey: 'src_repo' }, save = (over: object = {}) => writeFileSync(access, JSON.stringify({ ...good, ...over })); save();
  const run = (command: string, o: Record<string, string> = {}, env: Record<string, string> = {}) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, command, ...Object.entries({ db: join(dir, 'index', 'e.db'), access, commit, now: corpus.now, repo, match: '.', cases: access, ...o }).flatMap(([k, x]) => [`--${k}`, x])], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { dir, repo, access, save, run };
}

test('no index appears where it could be committed, or without rights', () => {
  const w = setup(), empty = () => assert.deepEqual([readdirSync(join(w.dir, 'index')), readdirSync(w.repo)], [[], ['.git']]);
  symlinkSync(w.repo, join(w.dir, 'way')); symlinkSync(join(w.repo, 'x.db'), join(w.dir, 'link.db'));
  for (const db of [join(w.repo, 'e.db'), join(w.repo, 'new', 'e.db'), join(w.dir, 'way', 'e.db'), join(w.dir, 'way', 'new', 'e.db')]) { const r = w.run('index-code', { db }); assert.equal(r.status, 1); assert.match(r.stderr, /outside every Git/, db); empty(); }
  assert.match(w.run('index-code', { db: join(w.dir, 'link.db') }).stderr, /is a link/); empty();
  for (const [over, why] of [[{ decisions: [] }, /may not be indexed/], [{ revocations: withdraw([], 'src_repo') }, /may not be indexed: revoked/], [{ revocations: [{ seq: 1 }] }, /failed/], [{ reader: { ...reader, scopes: [] } }, /names no reader/], [{ decisions: undefined }, /lacks decisions/]] as const) { w.save(over); assert.match(w.run('index-code').stderr, why); empty(); }
  w.save(); assert.match(w.run('index-code', { commit: 'HEAD' }).stderr, /full commit/); assert.match(w.run('ask').stderr, /missing/); empty();
  writeFileSync(join(w.repo, 'access.json'), readFileSync(w.access)); assert.match(w.run('ask', { access: join(w.repo, 'access.json') }).stderr, /outside every Git/);
});

test('a path, an address or a changed list never loads a model', () => {
  const w = setup(), ran = join(w.dir, 'ran'), evil = join(w.dir, 'evil.ts');
  writeFileSync(evil, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(ran)}, 'x'); export const embedder = {};`);
  for (const models of [evil, `file://${evil}`, './evil.ts', 'data:text/javascript,0', 'node:fs']) assert.match(w.run('compare', { models }).stderr, /approved no adapters/, models);
  const list = join(w.dir, 'adapters.json'), bytes = JSON.stringify({ schemaVersion: 'retrieval-adapters/1', adapters: [{ ...ENTRY, expiresAt: '2099-12-31T00:00:00Z' }] }); writeFileSync(list, bytes);
  const env = { AXAL_ADAPTERS: list, AXAL_ADAPTERS_SHA256: sha256(bytes) };
  assert.match(w.run('compare', { models: evil }, env).stderr, /no approved adapter has this name/);
  assert.match(w.run('compare', { models: 'local-embed' }, env).stderr, /no such driver/, 'the plain command has no gateway of its own');
  assert.match(w.run('compare', { models: 'local-embed' }, { ...env, AXAL_ADAPTERS_SHA256: sha256('other') }).stderr, /not the one the host approved/);
  assert.ok(!existsSync(ran));
});

const ENTRY: AdapterEntry = { name: 'local-embed', kind: 'embedder', driver: 'stand-in', model: 'trigram-hash/1', digest: sha256('weights') as AdapterEntry['digest'], dims: 512, approvedBy: 'host-owner', approvedAt: '2026-01-01T00:00:00Z', expiresAt: '2026-12-31T00:00:00Z' };
const RANK: AdapterEntry = { ...ENTRY, name: 'local-rank', kind: 'reranker', driver: 'ranker' }; delete RANK.dims;
const list = (...adapters: object[]) => { const b = Buffer.from(JSON.stringify({ schemaVersion: 'retrieval-adapters/1', adapters })); return readRegistry(b, sha256(b)); };

test('an approved adapter opens, and everything that differs from the approval is refused', () => {
  const NOW = '2026-06-01T00:00:00Z', stand = (adapter: object, digest = ENTRY.digest as string) => () => ({ adapter: adapter as never, digest }), drivers = { 'stand-in': stand(new TrigramEmbedder()), ranker: stand(new OverlapReranker()) };
  const ok = openAdapters(list(ENTRY, RANK), ['local-embed', 'local-rank'], drivers, () => NOW);
  assert.deepEqual([ok.embedder!.model, ok.reranker!.model], [`trigram-hash/1@${ENTRY.digest}@512d`, `word-overlap/1@${ENTRY.digest}`]);
  for (const [over, why] of [[{ digest: 'latest' }, /digest/], [{ path: '/x' }, /unknown field/], [{ name: '../x' }, /plain word/], [{ approvedBy: ' ' }, /nobody approved/], [{ dims: 0 }, /vector size/], [{ expiresAt: '2025-01-01T00:00:00Z' }, /no valid time|before it starts/], [{ kind: 'tool' }, /no kind/]] as const) assert.throws(() => list({ ...ENTRY, ...over }), why);
  assert.throws(() => list(ENTRY, ENTRY), /repeated/);
  const open = (e: object, d: object, now = NOW) => () => openAdapters(list(e), ['local-embed'], d as never, () => now);
  assert.throws(open(ENTRY, { 'stand-in': stand(new TrigramEmbedder(), sha256('other')) }), /another digest/);
  assert.throws(open(ENTRY, { 'stand-in': stand({ ...new TrigramEmbedder(), local: false }) }), /not local/);
  assert.throws(open({ ...ENTRY, dims: 256 }, drivers), /not the approved embedder/); assert.throws(open(ENTRY, { 'stand-in': stand(new OverlapReranker()) }), /not the approved embedder/);
  assert.throws(open(ENTRY, drivers, '2027-01-01T00:00:00Z'), /not in force/); assert.throws(open(ENTRY, drivers, '2025-06-01T00:00:00Z'), /not in force/);
  assert.throws(open({ ...ENTRY, driver: 'constructor' }, drivers), /no such driver/);
  assert.throws(() => openAdapters(list(ENTRY, { ...ENTRY, name: 'second' }), ['local-embed', 'second'], drivers, () => NOW), /one kind/);
});

test('behind the gateway, a result from other weights is refused at every call', async () => {
  let digest: string = ENTRY.digest;
  const gateway = { run: async (r: { input: { texts: string[] } }) => ({ status: 'completed', modelId: ENTRY.model, modelDigest: digest, output: { kind: 'embeddings', vectors: r.input.texts.map(() => new Array(512).fill(0.5)) } }) };
  const { embedder } = openAdapters(list({ ...ENTRY, driver: 'gateway' }), ['local-embed'], { gateway: gatewayDriver(gateway as never, 'internal' as never, () => ({}) as never) }, () => '2026-06-01T00:00:00Z');
  assert.equal((await embedder!.embed(['a', 'b'])).length, 2);
  digest = sha256('swapped'); await assert.rejects(embedder!.embed(['a']), /another model/);
});

test('models of the shelf open by name and digest, and stop when the approval ends or the shelf withdraws them', async () => {
  const LAST = '2026-12-30T23:59:59Z', END = '2026-12-31T00:00:00Z';
  let now = LAST, withdrawn = false, during = () => {}; const refs: string[] = [];
  const call = <T>(f: () => T) => async () => { if (withdrawn) throw new Error('MODEL_WITHDRAWN'); during(); return f(); };
  const shelf = {
    embedder: (ref: string) => { refs.push(ref); return { local: true as const, model: 'e', dims: 512, embed: call(() => [new Float32Array(512)]) }; },
    reranker: (ref: string) => { refs.push(ref); return { local: true as const, model: 'r', score: call(() => [0.5]) }; },
  };
  const open = () => openAdapters(list({ ...ENTRY, driver: 'shelf' }, { ...RANK, driver: 'shelf' }), ['local-embed', 'local-rank'], { shelf: localModelsDriver(shelf) }, () => now);
  const { embedder, reranker } = open(), both = [() => embedder!.embed(['a']), () => reranker!.score('q', ['a'])];
  assert.deepEqual(refs, [`${ENTRY.model}@${ENTRY.digest}`, `${RANK.model}@${RANK.digest}`]);
  for (const f of both) assert.equal((await f()).length, 1);
  withdrawn = true; for (const f of both) await assert.rejects(f(), /MODEL_WITHDRAWN/); withdrawn = false;
  for (const f of both) { now = LAST; during = () => { now = END; }; await assert.rejects(f(), /not in force/, 'it ended during the call'); }
  let ran = false; during = () => { ran = true; };
  for (const f of both) await assert.rejects(f(), /not in force/); assert.ok(!ran, 'an ended approval sends nothing to the model');
});

test('`--now` does not bring back a model whose approval has ended', () => {
  const w = setup(), list = join(w.dir, 'adapters.json'), bytes = JSON.stringify({ schemaVersion: 'retrieval-adapters/1', adapters: [{ ...ENTRY, approvedAt: '2020-01-01T00:00:00Z', expiresAt: '2020-06-01T00:00:00Z' }] }); writeFileSync(list, bytes);
  const r = w.run('compare', { models: 'local-embed', now: '2020-02-01T00:00:00Z' }, { AXAL_ADAPTERS: list, AXAL_ADAPTERS_SHA256: sha256(bytes) });
  assert.equal(r.status, 1); assert.match(r.stderr, /expired|approval/);
});

test('a judge needs a measured limit and the report behind it, and stops with its approval', async () => {
  const JUDGE: AdapterEntry = { ...RANK, name: 'local-judge', kind: 'judge', driver: 'judge', minSupport: 0.9, qualification: sha256('report') as `sha256:${string}` };
  const adapter = { local: true as const, model: 'j', minSupport: 0.51, support: async (_: string, ps: string[]) => ps.map(() => 0.95) }, drivers = { judge: () => ({ adapter, digest: ENTRY.digest }) };
  let now = '2026-06-01T00:00:00Z';
  const { judge } = openAdapters(list(JUDGE), ['local-judge'], drivers, () => now);
  assert.equal(judge!.minSupport, 0.9, 'the approved limit holds, not the one the driver names');
  assert.deepEqual(await judge!.support('q', ['p']), [0.95]);
  now = '2027-01-01T00:00:00Z'; await assert.rejects(judge!.support('q', ['p']), /not in force/);
  for (const over of [{ minSupport: undefined }, { minSupport: 0.5 }, { minSupport: 1.1 }, { qualification: undefined }, { qualification: 'yes' }]) assert.throws(() => list({ ...JUDGE, ...over }), /measured limit/);
  assert.throws(() => list({ ...RANK, minSupport: 0.9 }), /only a judge/);
  assert.throws(() => openAdapters(list(JUDGE), ['local-judge'], { judge: () => ({ adapter: new OverlapReranker(), digest: ENTRY.digest }) }, () => '2026-06-01T00:00:00Z'), /not a judge/);
  assert.throws(() => openAdapters(list(JUDGE), ['local-judge'], { judge: gatewayDriver({} as never, 'internal' as never, () => ({}) as never) }, () => '2026-06-01T00:00:00Z'), /no judge/);
  assert.throws(() => openAdapters(list(JUDGE), ['local-judge'], { judge: localModelsDriver({} as never) }, () => '2026-06-01T00:00:00Z'), /no judge/);
});
