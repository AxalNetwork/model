import { isAbsolute, normalize } from 'node:path';
import { AxalError, compileSchema, digestOf } from '#shared';
import { CAPABILITIES, checkIdentity, type Capability, type Discovered, type ModelAdapter, type ModelEntry } from '../../src/inference/index.ts';
import { localTransport, type LocalTarget, type Transport } from './http.ts';
import { LlamaCppAdapter } from './llama-cpp.ts';
import { MlxAdapter } from './mlx.ts';
import { OllamaAdapter } from './ollama.ts';

/** Where an operator started an approved model. It is data from the host's own settings, and it names no code. */
export type RuntimeSetting =
  | { modelId: string; runtime: 'llama.cpp'; at: LocalTarget; weightFiles: string[] }
  | { modelId: string; runtime: 'ollama'; at: LocalTarget; name: string }
  | { modelId: string; runtime: 'mlx-lm'; modelDirectory: string; python?: string; /** See `MlxOptions`. A server of llama.cpp is started with `confine.ts` instead. */ confined?: boolean };

const closed = (properties: Record<string, object>, optional: Record<string, object> = {}): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties: { ...properties, ...optional } });
const path = { type: 'string', pattern: '^/[^\\u0000]{1,1000}$' };
const modelId = { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,119}$' };
const at = { anyOf: [closed({ socketPath: path }), closed({ host: { enum: ['127.0.0.1', '::1'] }, port: { type: 'integer', minimum: 1, maximum: 65_535 } })] };
const issuesOf = compileSchema({ type: 'array', maxItems: 32, items: { anyOf: [
  closed({ modelId, runtime: { const: 'llama.cpp' }, at, weightFiles: { type: 'array', minItems: 1, maxItems: 64, uniqueItems: true, items: path } }),
  closed({ modelId, runtime: { const: 'ollama' }, at, name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._/-]{0,150}(:[A-Za-z0-9._-]{1,80})?$' } }),
  closed({ modelId, runtime: { const: 'mlx-lm' }, modelDirectory: path }, { python: path, confined: { type: 'boolean' } }),
] } });
export function parseRuntimeSettings(value: unknown): RuntimeSetting[] {
  const issues = issuesOf(value);
  if (issues.length) throw new AxalError('CONFIG_INVALID', 'the runtime settings do not have the expected form', { issues: issues.map((i) => ({ ...i, message: i.code })) });
  const settings = value as RuntimeSetting[];
  if (new Set(settings.map((s) => s.modelId)).size !== settings.length) throw new AxalError('CONFIG_INVALID', 'a model has two runtimes');
  for (const s of settings) for (const p of s.runtime === 'mlx-lm' ? [s.modelDirectory, ...(s.python ? [s.python] : [])] : [...('socketPath' in s.at ? [s.at.socketPath] : []), ...(s.runtime === 'llama.cpp' ? s.weightFiles : [])]) {
    if (!isAbsolute(p) || normalize(p) !== p) throw new AxalError('CONFIG_INVALID', 'a path must be absolute and without detours');
  }
  return settings;
}

/** Makes the adapter for a registered local model. There are three kinds, and a setting cannot add a fourth. */
export function openRuntime(entry: ModelEntry, s: RuntimeSetting, connect: (at: LocalTarget) => Transport = localTransport): ModelAdapter {
  if (entry.locality !== 'local' || entry.id !== s.modelId || entry.runtime.name !== s.runtime) throw new AxalError('CONFIG_INVALID', 'the setting does not belong to this registered model');
  const mode = entry.capabilities.includes('embed') ? 'embedding' : entry.capabilities.includes('rerank') ? 'reranking' : 'chat';
  if (s.runtime === 'mlx-lm') {
    if (mode !== 'chat') throw new AxalError('UNSUPPORTED_CAPABILITY', 'MLX-LM serves text models only');
    return new MlxAdapter({ modelDirectory: s.modelDirectory, contextTokens: entry.contextTokens, ...(s.python ? { python: s.python } : {}), ...(s.confined ? { confined: true } : {}) });
  }
  // A digest, because the account of the host must not hold a local path. One server of llama.cpp holds one model, and Ollama holds several.
  const residence = digestOf([s.runtime, s.at, s.runtime === 'ollama' ? s.name : null]);
  if (s.runtime === 'llama.cpp') return new LlamaCppAdapter({ residence, transport: connect(s.at), weightFiles: s.weightFiles, mode });
  if (mode === 'reranking') throw new AxalError('UNSUPPORTED_CAPABILITY', 'Ollama has no API for reranking');
  return new OllamaAdapter({ residence, transport: connect(s.at), model: s.name, contextTokens: entry.contextTokens, mode });
}

/** `not_started`: MLX-LM runs only during calls, so asking it would load the model. */
export type RuntimeState = { modelId: string; state: 'ready' | 'not_started' | 'unavailable' | 'mismatch' | 'incapable'; code: string | null; discovered: Record<Capability, boolean | null> };
const nothing = (): Record<Capability, boolean | null> => Object.fromEntries(CAPABILITIES.map((c) => [c, null])) as Record<Capability, boolean | null>;

/**
 * Looks at the approved runtimes and nowhere else: no port scan, no list of installed models, no download. A
 * runtime is ready when it answers, has loaded exactly the registered weights, and denies nothing the entry claims.
 */
export async function discoverRuntimes(models: readonly { entry: ModelEntry; adapter: ModelAdapter }[], o: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<RuntimeState[]> {
  return Promise.all(models.map(async ({ entry, adapter }): Promise<RuntimeState> => {
    const result = (state: RuntimeState['state'], code: string | null, found: Discovered = {}): RuntimeState => ({ modelId: entry.id, state, code, discovered: { ...nothing(), ...found } });
    if (!adapter.ping) return result('not_started', null);
    const timer = new AbortController(); const alarm = setTimeout(() => timer.abort(), o.timeoutMs ?? 60_000);
    const limit = o.signal ? AbortSignal.any([o.signal, timer.signal]) : timer.signal;
    const stopped = new Promise<never>((_, reject) => { const f = (): void => { reject(new AxalError(timer.signal.aborted ? 'TIMEOUT' : 'CANCELLED', 'stopped')); }; if (limit.aborted) f(); else limit.addEventListener('abort', f, { once: true }); });
    try {
      return await Promise.race([stopped, (async () => {
        await adapter.ping!(limit);
        checkIdentity(entry, await adapter.describe(limit));
        const found = await adapter.discover?.(limit) ?? {};
        return entry.capabilities.some((c) => found[c] === false) ? result('incapable', 'UNSUPPORTED_CAPABILITY', found) : result('ready', null, found);
      })()]);
    } catch (e) {
      const code = e instanceof AxalError ? e.code : 'ADAPTER_PROTOCOL';
      return result(code === 'MODEL_MISMATCH' || code === 'NETWORK_DISABLED' ? 'mismatch' : 'unavailable', code);
    } finally { clearTimeout(alarm); }
  }));
}
