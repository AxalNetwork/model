import { readFileSync } from 'node:fs';
import { AxalError, isUtc, type Sha256Digest } from '#shared';
import { weightsDigest } from '../../adapters/local/index.ts';
import type { ModelEntry, TaskClass } from '../../src/inference/index.ts';

type License = { spdx: string; evidence: 'license_file' | 'model_card_tag'; digest: Sha256Digest | null; rightsDecisionId: string | null };
export type RuntimeSupport = 'declared' | 'not_declared' | 'text_only_no_api';
export type CandidateModel = {
  id: string; repository: string; revision: string; role: 'coder' | 'router' | 'embedding' | 'reranker'; taskClasses: TaskClass[];
  /** `control` shows a limit. `unavailable` cannot run, and `excluded` may not run. Only a `candidate` can win. */
  status: 'candidate' | 'control' | 'unavailable' | 'excluded'; reason: string; control: 'dense' | 'larger_sparse' | null;
  architecture: string; parameters: number; activeParameters: number | null; publishedContextTokens: number;
  /** Layers that keep a full key and value cache. Hybrid models have few. */
  kv: { layers: number; heads: number; headDim: number };
  embeddingDimensions: number | null; license: License; runtimes: Record<'mlx-lm' | 'llama.cpp', RuntimeSupport>;
};
export type Artifact = {
  id: string; modelId: string; repository: string; revision: string; format: 'mlx' | 'gguf'; bits: 4 | 8; quantization: string;
  files: { name: string; size: number; sha256: string }[]; license: License; templateDigest: Sha256Digest | null;
};
export type Catalogue = {
  schemaVersion: 'axal.candidates/1'; collectedAt: string; source: string;
  runtimes: { name: 'mlx-lm' | 'llama.cpp'; version: string; revision: string | null; engine: string; digest: string | null; license: string; evidence: string }[];
  models: CandidateModel[]; artifacts: Artifact[];
};

export function parseCatalogue(value: unknown): Catalogue {
  const c = value as Catalogue;
  const bad = (why: string): never => { throw new AxalError('CATALOGUE_INVALID', why); };
  if (c?.schemaVersion !== 'axal.candidates/1' || !isUtc(c.collectedAt)) bad('unknown catalogue version or date');
  const models = new Map(c.models.map((m) => [m.id, m]));
  if (models.size !== c.models.length || new Set(c.artifacts.map((a) => a.id)).size !== c.artifacts.length) bad('an id is used twice');
  for (const x of [...c.models, ...c.artifacts]) if (!/^[0-9a-f]{40}$/.test(x.revision)) bad(`${x.id}: the revision must be a full commit`);
  for (const a of c.artifacts) {
    if (!models.has(a.modelId)) bad(`${a.id}: unknown model`);
    if (a.files.length === 0 || a.files.some((f) => !/^[0-9a-f]{64}$/.test(f.sha256) || !Number.isSafeInteger(f.size) || f.size < 1 || f.name.includes('/'))) bad(`${a.id}: every weight file needs a name, a size and a SHA-256`);
  }
  return c;
}
export const loadCatalogue = (): Catalogue => parseCatalogue(JSON.parse(readFileSync(new URL('./candidates.json', import.meta.url), 'utf8')));

export const bytesOf = (a: Artifact): number => a.files.reduce((n, f) => n + f.size, 0);
export const digestOfArtifact = (a: Artifact): Sha256Digest => weightsDigest(a.files);
export const runtimeOf = (a: Artifact): 'mlx-lm' | 'llama.cpp' => (a.format === 'mlx' ? 'mlx-lm' : 'llama.cpp');
export const modelOf = (c: Catalogue, a: Artifact): CandidateModel => c.models.find((m) => m.id === a.modelId)!;

/** Everything that stops this artifact from being run, apart from memory. An empty list never means "approved". */
export function blockers(c: Catalogue, a: Artifact): string[] {
  const m = modelOf(c, a);
  return [
    m.runtimes[runtimeOf(a)] !== 'declared' && 'RUNTIME_UNSUPPORTED',
    m.status === 'excluded' && 'LICENSE_NOT_REVIEWED',
    // A licence tag is a claim of the uploader. Somebody with authority has to accept it for each artifact.
    (m.license.rightsDecisionId === null || a.license.rightsDecisionId === null) && 'RIGHTS_DECISION_MISSING',
    a.templateDigest === null && !['embedding', 'reranker'].includes(m.role) && 'TEMPLATE_NOT_PINNED',
  ].filter((x): x is string => typeof x === 'string');
}

/** A registry entry for a pinned artifact. Memory and power stay projections until somebody measures them. */
export function entryFor(c: Catalogue, a: Artifact, use: { contextTokens: number; maxOutputTokens: number; parallel: number; peakBytes: number; milliwatts: number; rateCard: ModelEntry['rateCard'] }): ModelEntry {
  const m = modelOf(c, a);
  const runtime = c.runtimes.find((r) => r.name === runtimeOf(a))!;
  if (use.contextTokens > m.publishedContextTokens) throw new AxalError('CATALOGUE_INVALID', `${m.id} supports at most ${m.publishedContextTokens} tokens`);
  const rights = m.license.rightsDecisionId === null ? null : a.license.rightsDecisionId;
  return {
    id: a.id, locality: 'local', source: { repository: a.repository, revision: a.revision, baseRepository: m.repository, baseRevision: m.revision }, weightsDigest: digestOfArtifact(a), quantization: a.quantization, templateDigest: a.templateDigest,
    runtime: { name: runtime.name, version: runtime.name === 'mlx-lm' ? `${runtime.version}+${runtime.engine.replace(' ', '-')}` : runtime.version },
    license: { spdx: a.license.spdx, evidenceDigest: a.license.digest ?? m.license.digest, commercialUse: rights === null ? 'unknown' : 'permitted', decisionId: rights, expiresAt: null },
    capabilities: m.role === 'embedding' ? ['embed'] : m.role === 'reranker' ? ['rerank'] : ['generate', 'reason', 'tool_proposal'],
    contextTokens: use.contextTokens, maxOutputTokens: use.maxOutputTokens, parallel: use.parallel, memory: { peakBytes: use.peakBytes, basis: 'projected' }, power: { milliwatts: use.milliwatts, basis: 'rated_maximum' },
    embeddingDimensions: m.embeddingDimensions, rateCard: use.rateCard,
  };
}
