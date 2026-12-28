/**
 * The rehearsal (`rehearsal.ts`) with a runtime in a process of its own, behind the adapters that a real model uses (#141, #11).
 * The tests start the worker of this repository with invented MLX modules. This command uses an installed runtime and a model made of
 * random numbers. Such a model cannot answer, so the right end is a refusal that was paid once.
 *
 *   node test/integration/rehearsal-runtime.ts --mlx-python <venv>/bin/python | --llama-server <llama-server>
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError } from '#shared';
import { writeRandomModels } from '../../adapters/local/interop/random-models.ts';
import { LlamaCppAdapter, localTransport, MlxAdapter } from '../../adapters/local/index.ts';
import type { ModelAdapter, ModelEntry } from '../../src/inference/index.ts';
import { TASK_ID } from '../../security/testing.ts';
import { localEntry } from './admission-world.ts';
import { QUESTIONS, Rehearsal } from './rehearsal.ts';

/** Registers what the runtime shows now, as an operator does before a decision. */
export async function entryOf(adapter: ModelAdapter, over: Partial<ModelEntry> = {}): Promise<ModelEntry> {
  const i = await adapter.describe(AbortSignal.timeout(60_000));
  return localEntry({ runtime: { name: i.runtime, version: i.runtimeVersion }, weightsDigest: i.weightsDigest!, templateDigest: i.templateDigest, ...(i.configDigest ? { configDigest: i.configDigest } : {}), ...over });
}

/** `wait`: half of the answer, and the rest after `go`. */
export type Mode = 'answer' | 'hang' | 'crash' | 'wait';
/** MLX that is not there: the answer comes from a file, and the rest is the backend and the worker of this repository. */
const STUB = (control: string, backend: string): string => `
import importlib.metadata, json, os, sys, time, types
from types import SimpleNamespace as N
C = ${JSON.stringify(control)}
open(os.path.join(C, "pid"), "w").write(str(os.getpid()))
mx = types.ModuleType("mlx.core"); mlx = types.ModuleType("mlx"); lm = types.ModuleType("mlx_lm"); su = types.ModuleType("mlx_lm.sample_utils")
mx.random = N(seed=lambda s: None); mx.reset_peak_memory = lambda: None; mx.get_peak_memory = lambda: 1
seen = N(text="")
class Tok:
    added_tokens_decoder = {1: N(content="<|im_start|>", special=True)}
    def apply_chat_template(self, messages, add_generation_prompt, tokenize, enable_thinking):
        seen.text = next((m["content"] for m in messages if m["content"].startswith("Evidence follows as JSON")), "\\n[]")
        return list(range(sum(len(m["content"]) for m in messages) // 4))
def load(path, trust_remote_code=False): return object(), Tok()
def stream_generate(model, tok, prompt, max_tokens, sampler):
    plan = json.load(open(os.path.join(C, "plan.json")))
    with open(os.path.join(C, "calls"), "a") as f: f.write("x")
    evidence = json.loads(seen.text.split("\\n", 1)[1])
    claims = [{**c, "evidence": next((e["id"] for e in evidence if c["quote"] in e["text"]), "none")} for c in plan["claims"]]
    text = json.dumps({"complete": True, "claims": claims}); half = len(text) // 2
    yield N(text=text[:half], generation_tokens=1, finish_reason=None)
    if plan["mode"] == "crash": os._exit(9)
    while plan["mode"] == "hang" or (plan["mode"] == "wait" and not os.path.exists(os.path.join(C, "go"))): time.sleep(0.05)
    yield N(text=text[half:], generation_tokens=2, finish_reason="stop")
lm.load = load; lm.stream_generate = stream_generate; su.make_sampler = lambda temp: None; mlx.core = mx
sys.modules.update({"mlx": mlx, "mlx.core": mx, "mlx_lm": lm, "mlx_lm.sample_utils": su})
importlib.metadata.version = lambda name: "1.0.0"
exec(compile(open(${JSON.stringify(backend)}).read(), "mlx_backend.py", "exec"))
`;
export class WorkerModel {
  readonly adapter: MlxAdapter; readonly folder: string; readonly #control: string;
  constructor(dir: string) {
    this.folder = join(dir, 'model'); this.#control = join(dir, 'control'); mkdirSync(this.folder, { recursive: true }); mkdirSync(this.#control);
    for (const [name, text] of [['model.safetensors', 'invented'], ['chat_template.jinja', 'T'], ['tokenizer.json', '{}']] as const) writeFileSync(join(this.folder, name), text);
    writeFileSync(join(this.#control, 'calls'), ''); const backend = join(this.#control, 'backend.py');
    writeFileSync(backend, STUB(this.#control, fileURLToPath(new URL('../../adapters/local/mlx_backend.py', import.meta.url))));
    this.adapter = new MlxAdapter({ modelDirectory: this.folder, contextTokens: 8192, backend });
  }
  /** What the process does with the next question. */
  plan(claims: readonly { text: string; quote: string }[], mode: Mode = 'answer'): void { writeFileSync(join(this.#control, 'plan.json'), JSON.stringify({ claims, mode })); }
  go(): void { writeFileSync(join(this.#control, 'go'), ''); }
  /** How often a model really started to write, in any process. */
  get calls(): number { return readFileSync(join(this.#control, 'calls'), 'utf8').length; }
  get pid(): number { return Number(readFileSync(join(this.#control, 'pid'), 'utf8')); }
}

/** The runtime wrote to its end, and only what it wrote was refused. A time limit or a lost process proves nothing. */
const ENDED = new Set(['MODEL_FOUND_NO_ANSWER', 'MODEL_OUTPUT_INVALID', 'MODEL_OUTPUT_TRUNCATED', 'CLAIMS_NOT_SUPPORTED']);

async function main(): Promise<void> {
  const { values: v } = parseArgs({ options: { 'mlx-python': { type: 'string' }, 'llama-server': { type: 'string' } } }), context = 60_000;
  if (!v['mlx-python'] === !v['llama-server']) throw new AxalError('USAGE', 'name either --mlx-python or --llama-server');
  const dir = mkdtempSync(join(tmpdir(), 'axal-rehearsal-')); let server: ChildProcess | null = null, adapter: ModelAdapter | null = null, r: Rehearsal | null = null;
  try {
    const models = join(dir, 'models'); mkdirSync(models); mkdirSync(join(dir, 'world'));
    const m = writeRandomModels(models, context), socketPath = join(dir, 'model.sock');
    if (v['llama-server']) {
      server = spawn(v['llama-server'], ['--offline', '--host', socketPath, '-m', m.chat, '-c', String(context), '-np', '1'], { stdio: 'ignore' });
      const a = adapter = new LlamaCppAdapter({ transport: localTransport({ socketPath }), weightFiles: [m.chat], mode: 'chat' });
      for (let i = 0; ; i += 1) { try { await a.ping(AbortSignal.timeout(5000)); break; } catch (e) { if (i > 200) throw e; await sleep(100); } }
    } else adapter = new MlxAdapter({ modelDirectory: m.mlx, contextTokens: context, python: v['mlx-python']! });
    const entry = await entryOf(adapter, { contextTokens: context });
    r = await Rehearsal.create({ dir: join(dir, 'world'), model: { entry, adapter }, wallMs: 60_000 });
    const a = await r.ask(QUESTIONS.answered), held = r.ledger.account(TASK_ID).reserved.costMicros;
    console.log('A real runtime with random numbers as a model. This is no measurement.\n');
    console.log(JSON.stringify({ runtime: entry.runtime, status: a.status, reasons: a.reasons, withheld: a.withheld, budget: a.budget, trace: a.trace }, null, 2));
    const good = a.status === 'refused' && a.claims.length === 0 && a.budget.calls === 1 && a.budget.state === 'settled' && held === 0 && a.budget.inputTokens > 0 && ENDED.has(a.reasons.join());
    console.log(`Refused, shown nothing and paid once: ${good}`); if (!good) process.exitCode = 1;
  } finally { r?.close(); await adapter?.close(); server?.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e: unknown) => { console.error(e instanceof AxalError ? `${e.code}: ${e.message}` : e); process.exitCode = 1; });
