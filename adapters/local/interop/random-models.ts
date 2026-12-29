import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Writes three tiny models whose weights are random numbers: a chat model for MLX-LM and for llama.cpp, an embedding model
 * and a reranker. They know nothing and answer noise. They exist so that a real runtime can load something that
 * nobody has to download, license or approve. Nothing about quality, speed or memory can be learned from them.
 */
const WIDTH = 64, INNER = 128, LAYERS = 2, HEADS = 4;
export const CONTEXT = 2048;
export const TEMPLATE = "{% for m in messages %}<|im_start|>{{ m['role'] }}\n{{ m['content'] }}<|im_end|>\n{% endfor %}{% if add_generation_prompt %}<|im_start|>assistant\n{% endif %}";

/** One seed gives the same bytes everywhere. */
function numbers(seed: number): (...shape: number[]) => Tensor {
  let s = seed;
  const next = (): number => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return (...shape) => ({ shape, data: Float32Array.from({ length: shape.reduce((a, b) => a * b, 1) }, () => (next() - 0.5) * 0.2) });
}
type Tensor = { shape: number[]; data: Float32Array };
const filled = (value: number): Tensor => ({ shape: [WIDTH], data: new Float32Array(WIDTH).fill(value) });
const bytesOf = (t: Tensor): Buffer => { const b = Buffer.alloc(t.data.length * 4); t.data.forEach((v, i) => b.writeFloatLE(v, i * 4)); return b; };

function safetensors(tensors: Record<string, Tensor>): Buffer {
  const header: Record<string, unknown> = { __metadata__: { format: 'mlx' } }, parts: Buffer[] = [];
  let at = 0;
  for (const [name, t] of Object.entries(tensors)) { const b = bytesOf(t); header[name] = { dtype: 'F32', shape: t.shape, data_offsets: [at, at + b.length] }; at += b.length; parts.push(b); }
  let text = JSON.stringify(header);
  text += ' '.repeat((8 - (text.length % 8)) % 8);
  const size = Buffer.alloc(8); size.writeBigUInt64LE(BigInt(text.length));
  return Buffer.concat([size, Buffer.from(text), ...parts]);
}

/** Values of a GGUF header. The number is the type in the format, version 3. */
type Value = { u32: number } | { i32s: number[] } | { f32: number } | { bool: boolean } | { text: string } | { texts: string[] };
const u32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n: number): Buffer => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; };
const f32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeFloatLE(n); return b; };
const str = (s: string): Buffer => { const b = Buffer.from(s); return Buffer.concat([u64(b.length), b]); };
function encode(v: Value): Buffer {
  if ('u32' in v) return Buffer.concat([u32(4), u32(v.u32)]);
  if ('f32' in v) return Buffer.concat([u32(6), f32(v.f32)]);
  if ('bool' in v) return Buffer.concat([u32(7), Buffer.from([v.bool ? 1 : 0])]);
  if ('text' in v) return Buffer.concat([u32(8), str(v.text)]);
  if ('texts' in v) return Buffer.concat([u32(9), u32(8), u64(v.texts.length), ...v.texts.map(str)]);
  return Buffer.concat([u32(9), u32(5), u64(v.i32s.length), ...v.i32s.map(i32)]);
}
function gguf(meta: Record<string, Value>, tensors: Record<string, Tensor>): Buffer {
  const ALIGN = 32, infos: Buffer[] = [], data: Buffer[] = [];
  let at = 0;
  for (const [name, t] of Object.entries(tensors)) {
    const b = bytesOf(t), pad = (ALIGN - (b.length % ALIGN)) % ALIGN;
    infos.push(str(name), u32(t.shape.length), ...[...t.shape].reverse().map(u64), u32(0), u64(at));
    data.push(b, Buffer.alloc(pad)); at += b.length + pad;
  }
  const head = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(Object.keys(tensors).length), u64(Object.keys(meta).length), ...Object.entries(meta).flatMap(([k, v]) => [str(k), encode(v)]), ...infos]);
  return Buffer.concat([head, Buffer.alloc((ALIGN - (head.length % ALIGN)) % ALIGN), ...data]);
}

/** One token for each byte, written with the letters that GPT-2 uses for bytes. */
function byteLetters(): string[] {
  const plain = (b: number): boolean => (b >= 33 && b <= 126) || (b >= 161 && b <= 172) || b >= 174;
  let extra = 0;
  return Array.from({ length: 256 }, (_, b) => String.fromCodePoint(plain(b) ? b : 256 + extra++));
}

export type RandomModels = { mlx: string; chat: string; embedding: string; reranker: string; lora: string };
/** `context` is what the chat models say they were trained for. llama.cpp serves no more than that. */
export function writeRandomModels(folder: string, context = CONTEXT): RandomModels {
  const at: RandomModels = { mlx: join(folder, 'mlx'), chat: join(folder, 'chat.gguf'), embedding: join(folder, 'embedding.gguf'), reranker: join(folder, 'reranker.gguf'), lora: join(folder, 'lora.gguf') };
  mkdirSync(at.mlx, { recursive: true });
  const random = numbers(7), tokens = [...byteLetters(), '<|im_start|>', '<|im_end|>'], size = tokens.length, start = size - 2, end = size - 1;

  // ── One chat model in two formats ──
  const names = [['input_layernorm', 'attn_norm'], ['post_attention_layernorm', 'ffn_norm'], ['self_attn.q_proj', 'attn_q'], ['self_attn.k_proj', 'attn_k'], ['self_attn.v_proj', 'attn_v'], ['self_attn.o_proj', 'attn_output'], ['mlp.gate_proj', 'ffn_gate'], ['mlp.down_proj', 'ffn_down'], ['mlp.up_proj', 'ffn_up']] as const;
  const mlx: Record<string, Tensor> = {}, chat: Record<string, Tensor> = {};
  const both = (a: string, b: string, t: Tensor): void => { mlx[`${a}.weight`] = t; chat[`${b}.weight`] = t; };
  both('model.embed_tokens', 'token_embd', random(size, WIDTH)); both('model.norm', 'output_norm', filled(1)); both('lm_head', 'output', random(size, WIDTH));
  for (let i = 0; i < LAYERS; i += 1) for (const [a, b] of names) both(`model.layers.${i}.${a}`, `blk.${i}.${b}`, b.endsWith('norm') ? filled(1) : b === 'ffn_down' ? random(WIDTH, INNER) : b.startsWith('ffn') ? random(INNER, WIDTH) : random(WIDTH, WIDTH));
  const json = (name: string, value: unknown): void => writeFileSync(join(at.mlx, name), JSON.stringify(value));
  writeFileSync(join(at.mlx, 'model.safetensors'), safetensors(mlx));
  json('config.json', { architectures: ['LlamaForCausalLM'], model_type: 'llama', hidden_size: WIDTH, intermediate_size: INNER, num_hidden_layers: LAYERS, num_attention_heads: HEADS, num_key_value_heads: HEADS, rms_norm_eps: 1e-5, vocab_size: size, rope_theta: 10000, max_position_embeddings: context, tie_word_embeddings: false, bos_token_id: start, eos_token_id: end });
  json('tokenizer.json', {
    version: '1.0', truncation: null, padding: null, normalizer: null, post_processor: null,
    added_tokens: [start, end].map((id) => ({ id, content: tokens[id], single_word: false, lstrip: false, rstrip: false, normalized: false, special: true })),
    pre_tokenizer: { type: 'ByteLevel', add_prefix_space: false, trim_offsets: true, use_regex: true }, decoder: { type: 'ByteLevel', add_prefix_space: true, trim_offsets: true, use_regex: true },
    model: { type: 'BPE', dropout: null, unk_token: null, continuing_subword_prefix: null, end_of_word_suffix: null, fuse_unk: false, byte_fallback: false, ignore_merges: false, vocab: Object.fromEntries(tokens.slice(0, 256).map((t, i) => [t, i])), merges: [] },
  });
  json('tokenizer_config.json', { tokenizer_class: 'PreTrainedTokenizerFast', bos_token: tokens[start], eos_token: tokens[end], add_bos_token: false, model_max_length: context, chat_template: TEMPLATE });
  const frame = (arch: string, context: number): Record<string, Value> => ({ 'general.architecture': { text: arch }, 'general.name': { text: 'random' }, [`${arch}.context_length`]: { u32: context }, [`${arch}.embedding_length`]: { u32: WIDTH }, [`${arch}.block_count`]: { u32: LAYERS }, [`${arch}.feed_forward_length`]: { u32: INNER }, [`${arch}.attention.head_count`]: { u32: HEADS } });
  writeFileSync(at.chat, gguf({
    ...frame('llama', context), 'llama.attention.head_count_kv': { u32: HEADS }, 'llama.attention.layer_norm_rms_epsilon': { f32: 1e-5 }, 'llama.rope.dimension_count': { u32: WIDTH / HEADS }, 'llama.rope.freq_base': { f32: 10_000 }, 'llama.vocab_size': { u32: size },
    'tokenizer.ggml.model': { text: 'gpt2' }, 'tokenizer.ggml.pre': { text: 'gpt-2' }, 'tokenizer.ggml.tokens': { texts: tokens }, 'tokenizer.ggml.token_type': { i32s: tokens.map((_, i) => (i < start ? 1 : 3)) },
    // llama.cpp wants a list. This merge can never apply, because its result is no token.
    'tokenizer.ggml.merges': { texts: ['a b'] },
    'tokenizer.ggml.bos_token_id': { u32: start }, 'tokenizer.ggml.eos_token_id': { u32: end }, 'tokenizer.ggml.add_bos_token': { bool: false }, 'tokenizer.chat_template': { text: TEMPLATE },
  }, chat));
  writeFileSync(at.lora, gguf({ 'general.architecture': { text: 'llama' }, 'general.type': { text: 'adapter' }, 'adapter.type': { text: 'lora' }, 'adapter.lora.alpha': { f32: 400 } }, Object.fromEntries(Array.from({ length: LAYERS }, (_, i) => [[`blk.${i}.attn_q.weight.lora_a`, random(4, WIDTH)], [`blk.${i}.attn_q.weight.lora_b`, random(WIDTH, 4)]] as [string, Tensor][]).flat())));

  // ── Two small BERT models: a vector for a text, and a score for a pair ──
  const letters = Array.from({ length: 26 }, (_, i) => String.fromCharCode(97 + i)), words = ['[PAD]', '[UNK]', '[CLS]', '[SEP]', '[MASK]', ...letters.map((c) => `\u2581${c}`), ...letters];
  for (const [path, ranks] of [[at.embedding, false], [at.reranker, true]] as const) {
    const t: Record<string, Tensor> = { 'token_embd.weight': random(words.length, WIDTH), 'position_embd.weight': random(512, WIDTH), 'token_types.weight': random(2, WIDTH), 'token_embd_norm.weight': filled(1), 'token_embd_norm.bias': filled(0) };
    for (let i = 0; i < LAYERS; i += 1) {
      for (const [n, out, into] of [['attn_q', WIDTH, WIDTH], ['attn_k', WIDTH, WIDTH], ['attn_v', WIDTH, WIDTH], ['attn_output', WIDTH, WIDTH], ['ffn_up', INNER, WIDTH], ['ffn_down', WIDTH, INNER]] as const) { t[`blk.${i}.${n}.weight`] = random(out, into); t[`blk.${i}.${n}.bias`] = random(out); }
      for (const n of ['attn_output_norm', 'layer_output_norm']) { t[`blk.${i}.${n}.weight`] = filled(1); t[`blk.${i}.${n}.bias`] = filled(0); }
    }
    if (ranks) Object.assign(t, { 'cls.weight': random(WIDTH, WIDTH), 'cls.bias': random(WIDTH), 'cls.output.weight': random(1, WIDTH), 'cls.output.bias': random(1) });
    writeFileSync(path, gguf({
      ...frame('bert', 512), 'bert.attention.layer_norm_epsilon': { f32: 1e-12 }, 'bert.attention.causal': { bool: false }, 'bert.pooling_type': { u32: ranks ? 4 : 1 }, 'tokenizer.ggml.model': { text: 'bert' }, 'tokenizer.ggml.pre': { text: 'default' },
      'tokenizer.ggml.tokens': { texts: words }, 'tokenizer.ggml.token_type': { i32s: words.map((_, i) => (i < 5 ? 3 : 1)) }, 'tokenizer.ggml.token_type_count': { u32: 2 },
      'tokenizer.ggml.padding_token_id': { u32: 0 }, 'tokenizer.ggml.unknown_token_id': { u32: 1 }, 'tokenizer.ggml.bos_token_id': { u32: 2 }, 'tokenizer.ggml.eos_token_id': { u32: 3 }, 'tokenizer.ggml.seperator_token_id': { u32: 3 }, 'tokenizer.ggml.mask_token_id': { u32: 4 },
    }, t));
  }
  return at;
}
