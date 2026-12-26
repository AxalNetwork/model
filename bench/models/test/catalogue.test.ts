import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock } from '#shared';
import { assertModelEntry, SyntheticModel, type RuntimeIdentity } from '../../../src/inference/index.ts';
import { blockers, bytesOf, digestOfArtifact, entryFor, loadCatalogue, parseCatalogue } from '../catalogue.ts';
import { comparatorRateCard, loadComparators } from '../comparators.ts';
import { loadTiers } from '../../hardware/plan.ts';
import { embeddingRank, lexicalRank, rerankTop, RETRIEVAL_SET, runRetrieval, scoreRetrieval } from '../retrieval.ts';
import { syntheticBench } from '../synthetic.ts';
import { parseConfig, prepare, type RunConfig } from '../run.ts';

const c = loadCatalogue();
const artifact = (id: string) => c.artifacts.find((a) => a.id === id)!;

test('the catalogue pins every weight file, and an unpinned one is refused', () => {
  for (const a of c.artifacts) assert.match(digestOfArtifact(a), /^sha256:[0-9a-f]{64}$/, a.id);
  assert.ok(Math.abs(bytesOf(artifact('qwen3-coder-30b-a3b.mlx-4bit')) - 17.18e9) < 0.05e9);
  const broken = (change: (x: any) => void) => { const x = structuredClone(c) as any; change(x); return () => parseCatalogue(x); };
  for (const change of [(x: any) => { x.artifacts[0].revision = 'main'; }, (x: any) => { x.artifacts[0].files[0].sha256 = ''; }, (x: any) => { x.artifacts[0].files = []; }, (x: any) => { x.artifacts[1].id = x.artifacts[0].id; }, (x: any) => { x.artifacts[0].modelId = 'none'; }]) assert.throws(broken(change), { code: 'CATALOGUE_INVALID' });
});

test('a licence tag is not permission: no artifact can run without a rights decision', () => {
  assert.ok(c.artifacts.every((a) => blockers(c, a).includes('RIGHTS_DECISION_MISSING')));
  assert.ok(blockers(c, artifact('qwen4-35b-a3b.mlx-4bit')).includes('RUNTIME_UNSUPPORTED'));
  const entry = entryFor(c, artifact('qwen3.5-9b.gguf-q4_k_m'), { contextTokens: 8192, maxOutputTokens: 1000, parallel: 1, peakBytes: 1, milliwatts: 1, rateCard: { id: 'x', version: 1 } });
  assert.doesNotThrow(() => assertModelEntry(entry));
  assert.deepEqual([entry.license.commercialUse, entry.license.decisionId], ['unknown', null]);
  assert.throws(() => entryFor(c, artifact('qwen2.5-coder-32b.mlx-4bit'), { contextTokens: 65_536, maxOutputTokens: 1, parallel: 1, peakBytes: 1, milliwatts: 1, rateCard: { id: 'x', version: 1 } }), { code: 'CATALOGUE_INVALID' });
});

test('a price from the vendor becomes a price list, and a second-hand price does not', () => {
  const prices = loadComparators();
  const card = comparatorRateCard(prices, 'claude-sonnet-5-6');
  assert.equal(card.rates.output_tokens!.micros, 10_000_000);
  assert.equal(card.validUntil, '2027-01-23T00:00:00.000Z');
  assert.throws(() => comparatorRateCard(prices, 'gpt-6.2-sol'), { code: 'RATE_MISSING' });
});

const config = (over: Partial<RunConfig> = {}): RunConfig => parseConfig({
  profile: 'some-mac', seed: 'run-1', approval: { approver: 'human:operator', expiresAt: '2027-01-01T00:00:00.000Z', maxCostMicros: 1000, artifacts: [{ id: 'qwen3.5-9b.mlx-4bit', rightsDecisionId: 'dec_operator1' }] },
  subjects: [{ artifactId: 'qwen3.5-9b.mlx-4bit', contextTokens: 32_768, parallel: 1, mlx: { modelDirectory: '/models/x' } }], ...over,
});
const a = artifact('qwen3.5-9b.mlx-4bit');
const identity: RuntimeIdentity = { runtime: 'mlx-lm', runtimeVersion: '0.32.2+mlx-0.33.0', weightsDigest: digestOfArtifact(a), templateDigest: a.templateDigest, contextTokens: 32_768, locality: 'local' };
const ready = (cfg: RunConfig, over: Partial<RuntimeIdentity> = {}) => {
  let asked = 0;
  const fake = Object.assign(new SyntheticModel({ ...identity, embeddingDimensions: null, runtime: { name: 'mlx-lm', version: '' } } as never, () => '{}'), { describe: async () => { asked += 1; return { ...identity, ...over }; } });
  const run = prepare(cfg, c, loadTiers(), { totalBytes: 64 * 2 ** 30, adapterFor: () => fake }, new ManualClock('2026-12-24T13:00:00.000Z'), new AbortController().signal);
  return { run, asked: () => asked };
};

test('a real run needs an approval, the exact files and the settings of one runtime', async () => {
  const { subjects, modelBytes } = await ready(config()).run;
  assert.equal(subjects[0]!.entry.license.decisionId, 'dec_operator1');
  assert.doesNotThrow(() => assertModelEntry(subjects[0]!.entry));
  assert.ok(modelBytes({ build: true })! < modelBytes({ build: false })!);
  const approval = config().approval;
  for (const [cfg, code] of [
    [config({ approval: { ...approval, expiresAt: '2026-12-24T12:00:00.000Z' } }), 'RIGHTS_EXPIRED'],
    [config({ approval: { ...approval, artifacts: [{ id: 'gpt-oss-20b.mlx-mxfp4-q8', rightsDecisionId: 'dec_operator1' }] } }), 'RIGHTS_MISSING'],
    [config({ subjects: [{ artifactId: 'qwen3.5-9b.mlx-4bit', contextTokens: 8192, parallel: 1, llamaCpp: { socketPath: '/s', weightFile: '/w' } }] }), 'CONFIG_INVALID'],
    [config({ subjects: [{ artifactId: 'unknown', contextTokens: 8192, parallel: 1 }] }), 'MODEL_INVALID'],
  ] as const) { const r = ready(cfg); await assert.rejects(r.run, { code }); assert.equal(r.asked(), 0, `${code} is decided before a runtime is asked`); }
  await assert.rejects(ready(config(), { weightsDigest: digestOfArtifact(artifact('qwen3.5-9b.mlx-8bit')) }).run, { code: 'MODEL_MISMATCH' });
  await assert.rejects(ready(config(), { templateDigest: null }).run, { code: 'MODEL_MISMATCH' });
  assert.throws(() => parseConfig({ ...config(), hosted: true }), { code: 'CONFIG_INVALID' });
});

test('retrieval is compared with a lexical baseline, and reranking cannot find what it was not given', async () => {
  const signal = new AbortController().signal; let t = 0; const ms = () => (t += 1);
  const lexical = await scoreRetrieval('bm25', RETRIEVAL_SET, lexicalRank(RETRIEVAL_SET), ms);
  assert.equal(lexical.queries, 8);
  assert.ok(lexical.recallAt3 >= 4 && lexical.otherWordsRecallAt3 < 4, 'the set must leave something to improve');
  assert.deepEqual(lexical, await (async () => { t = 0; return scoreRetrieval('bm25', RETRIEVAL_SET, lexicalRank(RETRIEVAL_SET), ms); })());
  const perfect = { ...new SyntheticModel({ embeddingDimensions: 12 } as never, () => ''), managed: true, close: async () => {}, describe: async () => identity,
    embed: async (texts: readonly string[]) => ({ usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: null }, vectors: texts.map((x) => RETRIEVAL_SET.documents.map((d) => Number(d.text === x || RETRIEVAL_SET.queries.some((q) => q.text === x && q.relevant.includes(d.id))))) }),
    rerank: async (q: string, docs: readonly string[]) => ({ usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: null }, scores: docs.map((d) => Number(RETRIEVAL_SET.queries.find((x) => x.text === q)!.relevant.some((id) => RETRIEVAL_SET.documents.find((y) => y.id === id)!.text === d))) }) };
  assert.equal((await scoreRetrieval('embed', RETRIEVAL_SET, await embeddingRank(RETRIEVAL_SET, perfect, signal), ms)).recallAt1, 8);
  const reranked = await scoreRetrieval('rerank', RETRIEVAL_SET, rerankTop(RETRIEVAL_SET, lexicalRank(RETRIEVAL_SET), perfect, 3, signal), ms);
  assert.equal(reranked.recallAt1, lexical.recallAt3);
});

test('retrieval models are refused without rights or memory, and a run is paid and repeatable', async () => {
  const run = (over = {}) => { const o = syntheticBench(); return runRetrieval({ ...o, seed: 's', subjects: o.retrieval, ...over }); };
  const [x, y] = [await run(), await run()];
  assert.equal(x.digest, y.digest);
  assert.deepEqual(x.results.map((r) => [r.status, r.score!.queries]), [['run', 8], ['run', 8]]);
  assert.ok(x.results.every((r) => r.costMicros! > 0));
  assert.deepEqual((await run({ mayRun: () => false })).results.map((r) => r.reason), ['RIGHTS_MISSING', 'RIGHTS_MISSING']);
  assert.deepEqual((await run({ modelBytesAllowed: () => null })).results.map((r) => r.reason), ['INSUFFICIENT_MEMORY', 'INSUFFICIENT_MEMORY']);
});
