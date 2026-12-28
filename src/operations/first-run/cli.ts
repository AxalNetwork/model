/**
 * One supervised run of a local model that nobody qualified (#214). The guide is docs/operations/first-run.md.
 * The two folders belong to two people. Neither command prints a path, a question or an answer.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError, digestOf, systemClock } from '#shared';
import { gitRevision } from '../../../bench/models/authority.ts';
import { gitReader, loadProfiles, type CaseClasses, type PrivatePack, type SplitManifest } from '../../../eval/spec/index.ts';
import { casesSummary, codebaseCases, type GradingInput, type Labelled } from '../../../eval/specialty/index.ts';
import { FirstRunGrader, FirstRunHost, localRuntime, PURPOSES, type Purpose, type SignedReceipt } from './index.ts';

const USAGE = `Usage: npm run first-run -- <command> --home <private folder> [options]
Who runs the model:
  prepare                                    names every missing step, and starts nothing
  request --what rights|benchmark|candidate  writes down what a person has to sign
  run --what benchmark|candidate             starts the model. Needs all signatures
  runs                                       lists the runs and how they ended
  recover                                    writes the receipt of a run whose program died
  revoke --name <file>                       admits a signed withdrawal from revocations/
  loaded                                     models that count as loaded on this computer
  runtime-ended --id <n> --by human:<you>    says that you looked, and the runtime has ended
  handover --id <run>                        collects one run for the grader
Who grades, in another folder:
  questions                                  writes the questions without the answers
  grade                                      grades a run, and starts no model
  bundle                                     also joins it with the benchmark, for the reviewer`;
const ROOT = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));

const { values: v, positionals } = parseArgs({ allowPositionals: true, options: { home: { type: 'string' }, what: { type: 'string' }, id: { type: 'string' }, by: { type: 'string' }, name: { type: 'string' }, context: { type: 'string', default: '8192' } } });
const need = (k: 'home' | 'what' | 'id' | 'by' | 'name'): string => { const x = v[k]; if (!x) throw new AxalError('USAGE', `--${k} is required`); return x; };
const purpose = (): Purpose => { const p = PURPOSES.find((x) => x === need('what')); if (!p) throw new AxalError('USAGE', '--what is benchmark or candidate'); return p; };
const whole = (s: string): number => { if (!/^[0-9]{1,9}$/.test(s)) throw new AxalError('USAGE', 'a whole number is needed'); return Number(s); };
const stop = new AbortController(); for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => { stop.abort(); });

const host = async <T>(use: (h: FirstRunHost) => T | Promise<T>): Promise<T> => { const h = new FirstRunHost({ home: resolve(need('home')), repository: ROOT, clock: systemClock, runtime: localRuntime(), revision: () => gitRevision(ROOT) }); try { return await use(h); } finally { h.close(); } };
/** A run that was stopped is another exit code than one that never began. */
const ended = (s: SignedReceipt | null): unknown => { if (s && s.receipt.state !== 'finished') process.exitCode = 3; return s?.receipt ?? { runs: 'none is open' }; };
function graded<T>(use: (g: FirstRunGrader, cases: Labelled[], read: ReturnType<typeof gitReader>, by: GradingInput | undefined) => T): T {
  const g = new FirstRunGrader({ folder: resolve(need('home')), repository: ROOT, clock: systemClock }), read = gitReader(g.settings.source);
  // A fresh sealed set brings its own public manifest.
  const manifest = (g.folder.has('manifest.json') ? g.folder.json('manifest.json') : JSON.parse(readFileSync(new URL(`../../../eval/spec/manifests/${g.settings.split}.json`, import.meta.url), 'utf8'))) as SplitManifest;
  const pack = g.folder.json('pack.json') as PrivatePack, selection = g.folder.json('selection.json'), id = g.settings.profileId, profile = id === null ? null : loadProfiles().get(id);
  if (profile === undefined) throw new AxalError('GATE_PROFILE_MISSING', 'no gates have this id');
  const classes = profile ? g.folder.json('classes.json') as CaseClasses : null;
  const by = profile && classes ? { binding: { profile, pack: manifest.packCommitment, selection: digestOf(selection), classes: digestOf(classes) }, classes, sealed: { manifest, pack } } : undefined;
  return use(g, codebaseCases(manifest, pack, selection, read), read, by);
}
const commands: Record<string, () => unknown> = {
  prepare: () => host(async (h) => { const r = await h.prepare(stop.signal); if (!r.runnable.length) process.exitCode = 1; return r; }),
  request: () => host((h) => h.request(need('what') === 'rights' ? 'rights' : purpose(), stop.signal)),
  run: () => { const p = purpose(); return host(async (h) => ended(await h.run(p, stop.signal))); },
  runs: () => host((h) => h.runs.map(({ plan: _, ...r }) => r)),
  recover: () => host((h) => ended(h.recover())),
  revoke: () => host((h) => { h.revoke(need('name')); return { revoked: true }; }),
  loaded: () => host((h) => h.loaded(stop.signal)),
  'runtime-ended': () => host(async (h) => { await h.runtimeEnded(whole(need('id')), need('by'), stop.signal); return { recorded: true }; }),
  handover: () => host(async (h) => ({ folder: await h.handover(need('id')) })),
  questions: () => graded((g, cases, _read, by) => ({ file: 'out/questions.json', digest: g.questions(cases, by), summary: casesSummary(cases) })),
  grade: () => graded((g, cases, read, by) => { const { grade } = g.grade(cases, read, by), { metrics, gates } = grade.report; return { planned: grade.planned, unconfirmed: grade.unconfirmed, evidence: grade.evidence, profile: grade.profile, metrics, gates, grants: 'nothing' }; }),
  bundle: () => graded((g, cases, read, by) => { const b = g.bundle(cases, read, { contextTokens: whole(v.context), parallel: 1, build: false }, by); g.save(b); return { files: `out/${b.digest.slice(7, 19)}`, origin: b.result.origin, gatesPassed: b.result.gatesPassed, next: 'A person with another controller reviews these files' }; }),
};
try {
  const run = Object.hasOwn(commands, positionals[0] ?? '') ? commands[positionals[0] as string] : undefined;
  if (!run || positionals.length > 1) { console.log(USAGE); process.exitCode = positionals.length ? 2 : 0; } else console.log(JSON.stringify(await run(), null, 2));
} catch (error) {
  // Nothing of an unexpected error is shown: it could hold a path or a question.
  console.error(error instanceof AxalError ? `${error.code}: ${error.message}` : 'UNEXPECTED: the command failed');
  process.exitCode = error instanceof AxalError && error.code === 'USAGE' ? 2 : 1;
}
