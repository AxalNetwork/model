/** Typechecks one synthetic program in this process and prints the times. Started by `timed.ts`. */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const modules = (n: number, extra: string): string => `${Array.from({ length: n }, (_, i) => `export interface Row${i} { id: string; value: ${i}; nested: { a: number; b: string[] } }\nexport const make${i} = (id: string): Row${i} => ({ id, value: ${i}, nested: { a: ${i}, b: [id] } });`).join('\n')}\n${extra}`;
// A union of 12 bits is expanded into 4096 members and each member is rewritten: a typical accidental type explosion.
const EXPLOSION = "type Bit = '0' | '1';\ntype Bits = `${Bit}${Bit}${Bit}${Bit}${Bit}${Bit}${Bit}${Bit}${Bit}${Bit}${Bit}${Bit}`;\ntype Flip<S extends string> = S extends `${infer H}${infer T}` ? `${H extends '0' ? '1' : '0'}${Flip<T>}` : '';\nexport const flipped: Flip<Bits> = '111111111111';\n";
export const VARIANTS = { baseline: modules(150, ''), control: modules(150, '// a comment\n'), typeExplosion: modules(150, EXPLOSION) };
export type VariantName = keyof typeof VARIANTS;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , name, warmup, samples, lib] = process.argv;
  const { default: ts } = (await import(pathToFileURL(join(lib!, 'typescript.js')).href)) as { default: typeof import('typescript') };
  const options: import('typescript').CompilerOptions = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, lib: ['lib.es5.d.ts'], types: [] };
  const text = VARIANTS[name as VariantName];
  const host = ts.createCompilerHost(options);
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (file, target) => (file === 'main.ts' ? ts.createSourceFile(file, text, target) : read(file, target));
  const files = host.fileExists.bind(host);
  host.fileExists = (file) => file === 'main.ts' || files(file);
  const once = (): { ms: number; errors: number; instantiations: number } => {
    const start = performance.now();
    const program = ts.createProgram(['main.ts'], options, host);
    const errors = ts.getPreEmitDiagnostics(program).length;
    return { ms: performance.now() - start, errors, instantiations: program.getInstantiationCount() };
  };
  for (let i = 0; i < Number(warmup); i++) once();
  const runs = Array.from({ length: Number(samples) }, once);
  const use = process.resourceUsage();
  console.log(JSON.stringify({ samplesMs: runs.map((r) => Math.round(r.ms * 1000) / 1000), errors: runs[0]!.errors, instantiations: runs[0]!.instantiations, peakRssKiB: use.maxRSS, cpuMs: Math.round((use.userCPUTime + use.systemCPUTime) / 1000) }));
}
