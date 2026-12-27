/**
 * A failure as a record that somebody else can check (#20): what was seen, what the evidence supports as its cause, what
 * is only possible, which files it touches, what a fix could be, which tests decide, and what is still open.
 *
 * A symptom is not a cause. `TS2305 in a.ts` is where a compiler noticed something. The cause is `supported` only when
 * the source of both commits shows the mechanism, for example a name that the base exported and this commit does not.
 * Everything else that fits is `possible`. The record reads only, and proposes text for a person: it starts nothing.
 */
import { posix } from 'node:path';
import { AxalError, digestOf } from '#shared';
import { changedSymbols, directoryScans, orderMigrations, rankTests, Sources, type GraphEdge, type GraphQueries, type RankedChange, type RankedTest, type SchemaImpact } from '../graph/index.ts';
import type { CommitSha, Digest, Manifest, SourceRef } from '../mirror/index.ts';
import { diagnose } from './classify.ts';
import type { Cause, Diagnosis, DiagnosisInput, FailureSignature } from './contract.ts';
import type { ReleaseInvestigation } from './release.ts';
import { sameRun, sameTypes } from './same.ts';

export const DIAGNOSIS_RECORD = 'axal.diagnosis-record/1' as const;

export interface Symptom {
  id: string;
  code: FailureSignature['code'];
  subject: string;
  jobId: number;
  step: string | null;
  /** Where the tool noticed it, when the subject names a file of this commit. */
  place: SourceRef | null;
  /** The same line on the base. `not-read` never counts as `no`. */
  onBase: 'yes' | 'no' | 'not-read';
}
export type Mechanism =
  | 'export-removed' | 'module-moved' | 'module-removed' | 'import-wrong' | 'dependency-undeclared' | 'lockfile-behind' | 'dependency-changed'
  | 'migration-edited' | 'migration-number-shared' | 'migration-out-of-order' | 'migration-does-not-apply' | 'schema-reader-broken' | 'name-not-in-schema'
  | 'behaviour-changed' | 'test-changed' | 'signature-changed' | 'fails-on-base' | 'environment' | 'release-window';
export interface RecordedCause {
  id: string;
  status: 'supported' | 'possible';
  mechanism: Mechanism;
  claim: string;
  /** Symptoms it explains. */
  symptoms: string[];
  because: { statement: string; ref: SourceRef | null }[];
  /** Changed paths it rests on. Empty when the change is not the cause. */
  paths: string[];
  /** What would show that it is wrong. */
  wrongIf: string;
}
export interface CandidateFix { cause: string; what: string; at: SourceRef | null; /** `exact`: the text follows from the source. `direction`: a person has to choose. */ kind: 'exact' | 'direction'; risk: string }
export interface Uncertainty { about: string; detail: string }

export interface DiagnosisRecord {
  schemaVersion: typeof DIAGNOSIS_RECORD;
  repository: string;
  head: CommitSha;
  base: CommitSha | null;
  /** Everything needed to make this record again. */
  inputs: { diagnosis: Digest; classifier: string; headGraph: Digest; baseGraph: Digest | null; changes: Digest; schema: Digest | null };
  verdict: Diagnosis['verdict'];
  /** The kind of failure, as the rules see it. It says where the failure showed, and not why. */
  kind: Cause | null;
  symptoms: Symptom[];
  causes: RecordedCause[];
  /** Changed files that cannot have caused the failure they are listed for, and why. */
  ruledOut: { path: string; symptom: string; why: string }[];
  /** Symptoms that nothing above explains. */
  unexplained: string[];
  affected: { path: string; why: string }[];
  fixes: CandidateFix[];
  tests: { failing: string[]; first: { path: string; why: string }[]; scope: 'full-suite' };
  uncertainty: Uncertainty[];
  nextStep: string;
  digest: Digest;
}

export interface RecordSide { graph: GraphQueries; manifest: Manifest; source: ConstructorParameters<typeof Sources>[1] }
export interface RecordQuestion {
  input: DiagnosisInput;
  head: RecordSide;
  base: RecordSide | null;
  /** Changed paths from the base to the head. Null when they were not read. */
  changes: readonly RankedChange[] | null;
  schema?: SchemaImpact | null;
  release?: ReleaseInvestigation | null;
  /** Directories whose files a database applies once. */
  migrations?: readonly string[];
}

/** The compiler does not find a name, or a module. */
const LOST = new Set(['TS2304', 'TS2305', 'TS2306', 'TS2307', 'TS2459', 'TS2614', 'TS2694', 'TS2724', 'TS2792', 'TS7016']);
/** Files that no test names, and that can change how everything runs or compiles. */
const SETTINGS = /(?:^|\/)(?:package\.json|package-lock\.json|tsconfig[^/]*\.json|[^/]*\.config\.[cm]?[jt]s|wrangler[^/]*\.(?:toml|jsonc?)|\.npmrc|\.nvmrc|\.node-version)$/;
const TEXT = /\.(?:mdx?|txt)$/;
const lock = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|uv\.lock)$/;
const pack = /(?:^|\/)package\.json$/;
const label = (edge: GraphEdge): string => edge.label.split('.')[0]!;

interface Packages { dependencies: Map<string, string>; engines: string | null }
function packages(text: string | null): Packages | null {
  if (text === null) return null;
  try {
    const value = JSON.parse(text) as Record<string, Record<string, string> | undefined>;
    return { dependencies: new Map(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap((key) => Object.entries(value[key] ?? {})).filter((entry) => typeof entry[1] === 'string')), engines: value['engines']?.['node'] ?? null };
  } catch { return null; }
}
const major = (range: string): string => /(\d+)(?:\.(\d+))?/.exec(range)?.slice(1).filter(Boolean).slice(0, /^\D*0\./.test(range) ? 2 : 1).join('.') ?? range;

export async function recordDiagnosis(question: RecordQuestion): Promise<DiagnosisRecord> {
  const { input, head, base } = question;
  if (head.manifest.commit !== input.headSha || head.graph.info().commit !== input.headSha) throw new AxalError('DIAGNOSIS_COMMIT_MISMATCH', 'the graph is not of the commit that failed');
  if (base && (base.manifest.commit !== input.baseSha || base.graph.info().commit !== input.baseSha)) throw new AxalError('DIAGNOSIS_COMMIT_MISMATCH', 'the base graph is not of the base commit');
  if (question.schema && (question.schema.candidate.commit !== input.headSha || question.schema.base.commit !== input.baseSha)) throw new AxalError('DIAGNOSIS_COMMIT_MISMATCH', 'the schema report is of other commits');
  const diagnosis = diagnose(input);
  const now = new Sources(head.manifest, head.source);
  const was = base ? new Sources(base.manifest, base.source) : null;
  const changes = question.changes ?? [];
  const changed = new Map(changes.map((change) => [change.path, change]));
  for (const change of changes) if (change.previousPath) changed.set(change.previousPath, change);
  await now.load(changes.map((change) => change.path));
  await was?.load(changes.map((change) => change.previousPath ?? change.path));

  // Paths in a tool's output can start below the root of the repository.
  const paths = head.manifest.entries.map((entry) => entry.path);
  const locate = (text: string): string | null => {
    if (now.entry(text)) return text;
    const ends = paths.filter((path) => path.endsWith(`/${text.replace(/^\.?\//, '')}`));
    return ends.length === 1 ? ends[0]! : null;
  };
  const wholeLine = async (path: string, line: number): Promise<SourceRef | null> => {
    await now.load([path]);
    const text = now.text(path);
    if (text === null) return null;
    const lines = text.split('\n');
    if (line < 1 || line > lines.length) return null;
    const before = Buffer.byteLength(lines.slice(0, line - 1).join('\n')) + (line > 1 ? 1 : 0);
    return now.ref(path, [line, line, before, before + Buffer.byteLength(lines[line - 1]!)]);
  };
  const baseRead = input.baseline !== null && input.baseline.coverage.complete;
  const symptoms: Symptom[] = [];
  const given = new Map<string, FailureSignature>();
  /** Failures of this commit only: a line of another job set stays with its own commit. */
  const jobs = new Map(input.jobs.filter((job) => job.headSha === input.headSha).map((job) => [job.jobId, job]));
  for (const signature of input.signatures) {
    if (!jobs.has(signature.jobId) || jobs.get(signature.jobId)!.conclusion === 'success') continue;
    const name = /([\w@./()[\]-]+\.\w+)(?::(\d+))?$/.exec(signature.subject.replace(/ [›>].*$/, ''));
    const path = name ? locate(name[1]!) : null;
    const bare = signature.subject.replace(/:\d+$/, '');
    const onBase = input.baseline?.signatures.some((other) => other.code === signature.code && other.subject.replace(/:\d+$/, '') === bare && (signature.line === undefined || other.line === undefined || other.line === signature.line)) ? 'yes' as const : baseRead ? 'no' as const : 'not-read' as const;
    const id = `s${symptoms.length + 1}`;
    given.set(id, signature);
    symptoms.push({ id, code: signature.code, subject: signature.subject, jobId: signature.jobId, step: signature.step, place: path ? await wholeLine(path, Number(name![2] ?? 1)) : null, onBase });
  }

  const causes: RecordedCause[] = [];
  const fixes: CandidateFix[] = [];
  const uncertainty: Uncertainty[] = [];
  const affected = new Map<string, string>();
  const unsure = (about: string, detail: string): void => { if (!uncertainty.some((one) => one.about === about && one.detail === detail)) uncertainty.push({ about, detail }); };
  const cause = (one: Omit<RecordedCause, 'id'>): RecordedCause => {
    const known = causes.find((other) => other.mechanism === one.mechanism && other.claim === one.claim);
    if (known) { known.symptoms = [...new Set([...known.symptoms, ...one.symptoms])]; return known; }
    const made = { id: `c${causes.length + 1}`, ...one };
    causes.push(made);
    for (const path of one.paths) if (!affected.has(path)) affected.set(path, 'changed, and named by a cause');
    return made;
  };
  const fix = (of: RecordedCause, what: string, at: SourceRef | null, kind: CandidateFix['kind'], risk: string): void => { if (!fixes.some((one) => one.cause === of.id && one.what === what)) fixes.push({ cause: of.id, what, at, kind, risk }); };
  const top = (path: string): SourceRef | null => (now.entry(path) ? now.ref(path, [1, 1, 0, 0]) : was?.entry(path) ? was.ref(path, [1, 1, 0, 0]) : null);
  const nameOf = (id: string): string => id.slice(id.indexOf('#') + 1);

  // --- What the diagnosis already knows not to be in this change --------------------------------------------------
  const kind = diagnosis.hypotheses[0]?.cause ?? null;
  for (const symptom of symptoms.filter((one) => one.onBase === 'yes')) cause({ status: 'supported', mechanism: 'fails-on-base', claim: 'The commit that this change was tested against fails in the same way.', symptoms: [symptom.id], because: [{ statement: `the base commit has ${symptom.code}: ${symptom.subject}`, ref: null }], paths: [], wrongIf: 'the base passes this job when it is read again' });
  if (diagnosis.verdict === 'cause-identified' && (kind === 'runner-capacity' || kind === 'flaky-test')) cause({ status: kind === 'flaky-test' ? 'possible' : 'supported', mechanism: 'environment', claim: diagnosis.hypotheses[0]!.summary, symptoms: symptoms.filter((one) => ['runner-lost', 'no-space', 'out-of-memory', 'timeout'].includes(one.code) || kind === 'flaky-test').map((one) => one.id), because: diagnosis.hypotheses[0]!.supporting.map((item) => ({ statement: item.statement, ref: null })), paths: [], wrongIf: 'the same failure comes back on a healthy runner' });

  const open = (): Symptom[] => symptoms.filter((one) => !causes.some((known) => known.status === 'supported' && known.symptoms.includes(one.id)));

  // --- A name or a file that is gone -----------------------------------------------------------------------------
  const spread = (target: string, except: string): void => {
    for (const use of base?.graph.usersOf(target).results ?? []) if (use.path !== except && now.entry(use.path) && !affected.has(use.path)) affected.set(use.path, `uses ${nameOf(target)} in the base`);
  };
  const importers = (file: string): string[] => (base?.graph.impactedFiles([file], 1).results ?? []).filter((item) => item.distance === 1 && item.via.at(-1)?.edge === 'imports').map((item) => item.path);
  /** Names a module gives, with what each leads to. Null when a module it passes on is not known. */
  const exportsOf = async (graph: GraphQueries, sources: Sources, module: string, seen = new Set<string>()): Promise<Map<string, string | null> | null> => {
    if (seen.has(module)) return new Map();
    seen.add(module);
    if (!sources.entry(module)) return null;
    await sources.load([module]);
    const lines = (sources.text(module) ?? '').split('\n');
    const out = new Map<string, string | null>();
    let known = true;
    for (const edge of graph.edgesOf(module)) {
      if (edge.kind === 'exports') out.set(edge.label, edge.to);
      else if (edge.kind === 'imports' && edge.reason === 'reexport' && /\*(?!\s*as\b)/.test(lines[edge.ref.startLine - 1] ?? '')) {
        const more = edge.to ? await exportsOf(graph, sources, edge.to, seen) : null;
        if (!more) known = false;
        for (const [name, to] of more ?? []) if (!out.has(name) && name !== 'default') out.set(name, to);
      }
    }
    return known || out.size ? out : null;
  };
  /** The same text under another name, so that a rename is told from a removal. */
  const renamedTo = (file: string, name: string): string | null => {
    const old = base?.graph.definition({ name, path: file, includeNonProduction: true }).results[0];
    const [before, after] = [was?.text(file) ?? null, now.text(file)];
    if (!old || before === null || after === null) return null;
    const cut = (text: string, ref: SourceRef): string => Buffer.from(text).subarray(ref.startByte, ref.endByte).toString();
    const body = cut(before, old.ref);
    return changedSymbols(file, before, after)?.names.filter((other) => !other.includes('.')).find((other) => {
      const next = head.graph.definition({ name: other, path: file, includeNonProduction: true }).results[0];
      return next !== undefined && !base!.graph.definition({ name: other, path: file, includeNonProduction: true }).results.length && cut(after, next.ref).replace(new RegExp(`\\b${other}\\b`, 'g'), name) === body;
    }) ?? null;
  };
  /** `path` asks `module` for `name`, and does not get it. `module` is null when the file itself is not there. */
  const gone = async (symptom: Symptom, path: string, written: string, module: string | null, name: string | null): Promise<boolean> => {
    await now.load([path]);
    const at = head.graph.edgesOf(path).find((edge) => edge.resolution === 'unresolved' && (name === null ? edge.kind === 'imports' && edge.label === written : label(edge) === name))?.ref ?? top(path);
    const wants = (sources: Sources | null, from: string): boolean => { const text = sources?.text(from) ?? null; return text !== null && text.includes(written) && (name === null || new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\b`).test(text)); };
    const importer = changed.get(path);
    if (module === null) {
      const file = posix.join(posix.dirname(path), written);
      const target = [file, `${file}.ts`, `${file}.tsx`, `${file}.js`, `${file}/index.ts`, `${file}/index.js`, file.replace(/\.js$/, '.ts'), file.replace(/\.jsx$/, '.tsx')].find((one) => was?.entry(one));
      const change = target ? changed.get(target) : undefined;
      if (target && change?.change === 'renamed' && change.previousPath === target) {
        const one = cause({ status: 'supported', mechanism: 'module-moved', claim: `${target} moved to ${change.path}, and code still uses the old path.`, symptoms: [symptom.id], because: [{ statement: `${path} imports ${written}`, ref: at }, { statement: 'the base has the file here', ref: was!.ref(target, [1, 1, 0, 0]) }], paths: [change.path, target], wrongIf: `${target} exists in this commit` });
        for (const user of [path, ...importers(target)]) {
          const left = now.entry(user) ? head.graph.edgesOf(user).find((edge) => edge.kind === 'imports' && edge.resolution === 'unresolved' && posix.join(posix.dirname(user), edge.label).startsWith(target.replace(/\.\w+$/, ''))) : undefined;
          if (left) fix(one, `Import from ${change.path} in ${user}.`, left.ref, 'exact', 'None beyond the import, if the file was only moved.');
          if (left && !affected.has(user)) affected.set(user, `imports ${target}`);
        }
        return true;
      }
      if (target && change?.change === 'deleted') {
        const one = cause({ status: 'supported', mechanism: 'module-removed', claim: `This commit deletes ${target}, and code still uses it.`, symptoms: [symptom.id], because: [{ statement: `${path} imports ${written}`, ref: at }, { statement: 'the base has the file here', ref: was!.ref(target, [1, 1, 0, 0]) }], paths: [target], wrongIf: `${target} exists in this commit` });
        fix(one, `Bring ${target} back, or remove its use in ${path}.`, at, 'direction', 'Removing the use can remove behaviour that somebody needs.');
        for (const user of importers(target)) if (now.entry(user) && !affected.has(user)) affected.set(user, `imports ${target}`);
        return true;
      }
      if (importer && was && !target) {
        const one = cause({ status: 'supported', mechanism: 'import-wrong', claim: `${path} imports ${written}, which neither commit has.`, symptoms: [symptom.id], because: [{ statement: `${path} is part of the change`, ref: at }], paths: [path], wrongIf: 'a build step writes the file' });
        fix(one, `Correct the path ${written} in ${path}, or add the file.`, at, 'direction', 'A generated file has to come from its build step.');
        return true;
      }
      return false;
    }
    if (name === null || !was || !base) return false;
    // A module that moved has its old names at the old path.
    const before = changed.get(module)?.previousPath ?? module;
    const had = await exportsOf(base.graph, was, before);
    const has = await exportsOf(head.graph, now, module);
    if (has === null || had === null || has.has(name)) return false;
    if (!had.has(name)) {
      if (!importer || (wants(was, importer.previousPath ?? path) && importer.change !== 'added')) return false;
      const one = cause({ status: 'supported', mechanism: 'import-wrong', claim: `${path} asks ${module} for ${name}, which it has in neither commit.`, symptoms: [symptom.id], because: [{ statement: `${path} is part of the change`, ref: at }], paths: [path], wrongIf: `${module} exports ${name} in this commit` });
      fix(one, `Correct the name in ${path}, or add ${name} to ${module}.`, at, 'direction', 'Adding it can repeat something that exists under another name.');
      return true;
    }
    const target = had.get(name) ?? null;
    const origin = target?.includes('#') ? target.slice(0, target.indexOf('#')) : null;
    const inner = target ? nameOf(target) : name;
    // The file that defined it, if it lost it. Otherwise the module in between that no longer passes it on.
    const definer = origin && changed.has(origin) && origin !== before && !(await exportsOf(head.graph, now, now.entry(origin) ? origin : changed.get(origin)!.path))?.has(inner) ? origin : null;
    const file = definer ?? (changed.has(module) ? module : origin && changed.has(origin) ? origin : null);
    if (!file) return false;
    const here = now.entry(file) ? head.graph.definition({ name: inner, path: file, includeNonProduction: true }).results : [];
    const next = here.length ? null : renamedTo(file, inner);
    const old = origin ? base.graph.definition({ name: inner, path: origin, includeNonProduction: true }).results[0] : undefined;
    const one = cause({ status: 'supported', mechanism: 'export-removed', symptoms: [symptom.id], paths: [file], wrongIf: `${file} exports ${inner} in this commit`,
      claim: here.length ? `${file} still has ${inner} and no longer exports it.` : next ? `This commit renames ${inner} in ${file} to ${next}, and code still uses the old name.` : `This commit takes ${inner} out of ${file}, and code still uses it.`,
      because: [{ statement: `${path} asks ${module} for ${name}`, ref: at }, ...(old ? [{ statement: `the base defines ${inner} here`, ref: old.ref }] : [])] });
    if (here.length) fix(one, `Export ${inner} from ${file} again.`, here[0]!.ref, 'exact', 'It was perhaps made private on purpose.');
    else if (next) fix(one, `Use ${next} in ${path}.`, at, 'exact', 'None, if it was only renamed.');
    else fix(one, `Bring ${inner} back in ${file}, or change its users.`, at, 'direction', 'Every user in the list of affected files breaks in the same way.');
    if (target) spread(target, path);
    return true;
  };
  /** What an import near this line asks for: the text of the module, and the names. */
  const importsAt = async (path: string, line: number): Promise<{ written: string; module: string | null; names: string[] }[]> => {
    await now.load([path]);
    const text = now.text(path) ?? '';
    const start = text.split('\n').slice(0, line - 1).join('\n').length;
    const end = start + (text.split('\n')[line - 1]?.length ?? 0) + 1;
    const here = text.slice(start, end);
    const out: { written: string; module: string | null; names: string[] }[] = [];
    for (const match of text.matchAll(/\b(?:import|export)\b([^;'"]*?)\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(?\s*['"]([^'"]+)['"]/g)) {
      if (match.index + match[0].length < start || match.index > end) continue;
      const written = (match[2] ?? match[3])!;
      const names = [.../\{([^}]*)\}/.exec(match[1] ?? '')?.[1]?.split(',') ?? []].map((part) => part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]!).filter((name) => name && new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(here));
      out.push({ written, module: head.graph.edgesOf(path).find((edge) => edge.kind === 'imports' && edge.label === written)?.to ?? null, names });
    }
    return out;
  };

  // --- Packages ---------------------------------------------------------------------------------------------------
  const nearest = (path: string): string | null => { for (let at = path; at.includes('/'); ) { at = at.slice(0, at.lastIndexOf('/')); if (now.entry(`${at}/package.json`)) return `${at}/package.json`; } return now.entry('package.json') ? 'package.json' : null; };
  const undeclared = async (symptom: Symptom, name: string, from: string | null): Promise<boolean> => {
    if (/^[./]|^(?:node|cloudflare|virtual):/.test(name)) return false;
    const wanted = name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/');
    const file = from ? nearest(from) : 'package.json';
    if (!file || !now.entry(file)) return false;
    await now.load([file, 'package.json']);
    await was?.load([file, 'package.json']);
    const declared = [file, 'package.json'].some((path) => packages(now.text(path))?.dependencies.has(wanted));
    if (declared) return false;
    const before = [file, 'package.json'].some((path) => packages(was?.text(path) ?? null)?.dependencies.has(wanted));
    const brought = from !== null && changed.has(from);
    if (!before && !brought) return false;
    const one = cause({ status: 'supported', mechanism: 'dependency-undeclared', claim: before ? `This commit removes ${wanted} from ${file}, and code still uses it.` : `This commit uses ${wanted}, which ${file} does not declare.`, symptoms: [symptom.id], because: [{ statement: `${file} does not name ${wanted}${before ? ', and in the base it did' : ''}`, ref: top(file) }], paths: before ? [file] : [from!], wrongIf: `${wanted} is declared in a package file above ${from ?? 'the code'}` });
    fix(one, before ? `Declare ${wanted} in ${file} again, with its lockfile entry, or remove its use.` : `Declare ${wanted} in ${file} with its lockfile entry, or do without it.`, top(file), 'direction', 'A new package needs the review that the repository asks for.');
    return true;
  };
  const versions = (symptomIds: string[]): boolean => {
    let any = false;
    for (const change of changes.filter((item) => pack.test(item.path) && item.change === 'modified')) {
      const [old, next] = [packages(was?.text(change.path) ?? null), packages(now.text(change.path))];
      if (!old || !next) continue;
      const moved = [...next.dependencies].filter(([name, range]) => old.dependencies.get(name) !== range).map(([name, range]) => ({ name, from: old.dependencies.get(name) ?? null, to: range }));
      const dropped = [...old.dependencies.keys()].filter((name) => !next.dependencies.has(name));
      const directory = change.path.slice(0, -'package.json'.length);
      const locks = head.manifest.entries.filter((entry) => lock.test(entry.path) && entry.path.slice(0, entry.path.lastIndexOf('/') + 1) === directory).map((entry) => entry.path);
      if ((moved.length || dropped.length) && locks.length && was && locks.every((path) => was.entry(path)?.blob === now.entry(path)!.blob) && symptoms.some((one) => symptomIds.includes(one.id) && one.code === 'install-error' && !/ERESOLVE|EBADENGINE/.test(one.subject))) {
        const one = cause({ status: 'supported', mechanism: 'lockfile-behind', claim: `${change.path} changes ${[...moved.map((item) => item.name), ...dropped].join(', ')}, and ${locks[0]} did not change with it.`, symptoms: symptomIds, because: [{ statement: `${locks[0]} is the same file in both commits`, ref: top(locks[0]!) }, { statement: `${change.path} asks for ${moved.map((item) => `${item.name} ${item.to}`).join(', ') || 'fewer packages'}`, ref: top(change.path) }], paths: [change.path], wrongIf: 'the lockfile already holds these versions' });
        fix(one, `Write ${locks[0]} again with the package manager, and commit it.`, top(locks[0]!), 'exact', 'Read the new lockfile: it can bring other versions along.');
        any = true;
      } else for (const item of moved.filter((entry) => entry.from !== null && major(entry.from) !== major(entry.to))) {
        const users = head.graph.references(`pkg:${item.name}`, 50).results.map((edge) => edge.ref.path);
        const one = cause({ status: 'possible', mechanism: 'dependency-changed', claim: `${change.path} moves ${item.name} from ${item.from} to ${item.to}, which can be incompatible.`, symptoms: symptomIds, because: [{ statement: `the range changed its major version`, ref: top(change.path) }], paths: [change.path], wrongIf: `the failure stays with ${item.name} ${item.from}` });
        fix(one, `Read what ${item.name} ${major(item.to)} changed, then adapt its users or go back to ${item.from}.`, top(change.path), 'direction', 'Going back can bring a fixed fault back.');
        for (const path of new Set(users)) if (!affected.has(path)) affected.set(path, `imports ${item.name}`);
        any = true;
      }
    }
    return any;
  };

  // --- Migrations -------------------------------------------------------------------------------------------------
  const isMigration = (path: string): boolean => (question.migrations ?? []).some((directory) => path.startsWith(`${directory}/`)) && path.endsWith('.sql');
  const migrations = (symptom: Symptom | null): boolean => {
    let any = false;
    const ids = symptom ? [symptom.id] : [];
    const files = paths.filter(isMigration);
    for (const change of changes.filter((item) => isMigration(item.path) || (item.previousPath !== undefined && isMigration(item.previousPath)))) {
      if (change.change !== 'added') {
        const file = change.previousPath ?? change.path;
        const one = cause({ status: symptom && symptom.code !== 'migration-apply' ? 'supported' : 'possible', mechanism: 'migration-edited', claim: `This commit ${change.change === 'deleted' ? 'deletes' : change.change === 'renamed' ? 'renames' : 'edits'} ${file}, which is in the base already.`, symptoms: ids, because: [{ statement: `${file} is in the base with other content or another name`, ref: was?.entry(file) ? was.ref(file, [1, 1, 0, 0]) : null }], paths: [change.path], wrongIf: 'no database has run this file' });
        fix(one, `Put ${file} back as it was, and make the change in a new migration.`, top(change.path), 'exact', 'A database that ran the old file does not run it again.');
        any = true;
        continue;
      }
      const number = /(\d+)[^/]*\.sql$/.exec(change.path)?.[1];
      const twin = files.find((path) => path !== change.path && /(\d+)[^/]*\.sql$/.exec(path)?.[1] === number && number !== undefined);
      if (twin) {
        const one = cause({ status: symptom && symptom.code !== 'migration-apply' ? 'supported' : 'possible', mechanism: 'migration-number-shared', claim: `${change.path} has the number of ${twin}.`, symptoms: ids, because: [{ statement: `both start with ${number}`, ref: top(twin) }], paths: [change.path], wrongIf: 'the runner orders files by their whole name and accepts equal numbers' });
        fix(one, `Give ${change.path} a new number after every file in the base.`, top(change.path), 'exact', 'Only safe while no database has run it.');
        any = true;
      }
      const last = orderMigrations(files.filter((path) => was?.entry(path))).at(-1);
      if (last && orderMigrations([last, change.path])[0] === change.path && !twin) {
        const one = cause({ status: 'possible', mechanism: 'migration-out-of-order', claim: `${change.path} sorts before ${last}, which is in the base already.`, symptoms: ids, because: [{ statement: 'an existing database runs it later than a new one does', ref: top(change.path) }], paths: [change.path], wrongIf: 'the two files touch different tables' });
        fix(one, `Give ${change.path} a number after ${last}.`, top(change.path), 'exact', 'Only safe while no database has run it.');
        any = true;
      }
    }
    for (const gap of question.schema?.gaps ?? []) if (gap.code === 'does-not-apply' && gap.ref && (!symptom || gap.ref.path.endsWith(symptom.subject))) {
      const one = cause({ status: 'supported', mechanism: 'migration-does-not-apply', claim: `A statement in ${gap.ref.path} does not fit the schema before it: ${gap.detail}.`, symptoms: ids, because: [{ statement: gap.detail, ref: gap.ref }], paths: [gap.ref.path], wrongIf: 'the database had this table or column from somewhere else' });
      fix(one, 'Correct this statement, or put the migration that it needs before it.', gap.ref, 'direction', 'Edit it only while no database has run it.');
      any = true;
    }
    return any;
  };
  const readers = (ids: string[]): boolean => {
    const broken = (question.schema?.findings ?? []).filter((one) => one.class === 'definite' && one.schema === 'candidate' && one.worker !== 'base' && one.consumer.kind === 'statement');
    for (const one of broken.slice(0, 10)) {
      const made = cause({ status: 'possible', mechanism: 'schema-reader-broken', claim: `${one.consumer.symbol} ${one.what}.`, symptoms: ids, because: [{ statement: 'the statement does not fit the new schema', ref: one.consumer.ref }, { statement: 'this changed the schema', ref: one.definition }], paths: one.definition ? [one.definition.path] : [], wrongIf: 'the failing test never runs this statement' });
      fix(made, `Change the statement in ${one.consumer.ref.path} together with the migration.`, one.consumer.ref, 'direction', one.decides.length ? 'It decides who is let in. Test that others are still refused.' : 'The old Worker can still be running when the migration is applied.');
      if (!affected.has(one.consumer.ref.path)) affected.set(one.consumer.ref.path, 'reads or writes what the migration changed');
    }
    return broken.length > 0;
  };

  // --- By elimination: which changed files can reach the failure, and which of them can have changed it ---------------
  const ruledOut: DiagnosisRecord['ruledOut'] = [];
  const out = (path: string, symptom: string, why: string): void => { if (!ruledOut.some((one) => one.path === path && one.symptom === symptom)) ruledOut.push({ path, symptom, why }); };
  const memo = new Map<string, boolean | null>();
  const same = (mode: 'run' | 'types', change: RankedChange): boolean | null => {
    const key = `${mode} ${change.path}`;
    if (!memo.has(key)) memo.set(key, change.change === 'added' || change.change === 'deleted' ? false : (mode === 'run' ? sameRun : sameTypes)(change.path, was?.text(change.previousPath ?? change.path) ?? null, now.text(change.path)));
    return memo.get(key)!;
  };
  /** Files that this one loads, in either commit, with the distance. `unsure` when an import on the way is not known. */
  const loads = (path: string, types: boolean): { files: Map<string, number>; unsure: boolean } => {
    const files = new Map<string, number>([[path, 0]]);
    let unsure = false;
    for (const [from, distance] of files) for (const [side, sources] of [[head, now], ...(base && was ? [[base, was] as const] : [])] as [RecordSide, Sources][]) {
      if (!sources.entry(from)) continue;
      for (const edge of side.graph.edgesOf(from)) {
        if (edge.kind !== 'imports' || (!types && edge.reason === 'type')) continue;
        if (edge.resolution === 'unresolved') unsure = true;
        else if (edge.to && !edge.to.startsWith('pkg:') && !files.has(edge.to)) files.set(edge.to, distance + 1);
      }
    }
    return { files, unsure };
  };
  const scans = await directoryScans(head.manifest, head.source);
  const reach = new Map<RankedChange, RankedTest[]>();
  const reached = (change: RankedChange): RankedTest[] => { let list = reach.get(change); if (!list) reach.set(change, list = rankTests(head.graph, [change], { scans, ...(base ? { before: base.graph } : {}) }).first); return list; };
  /** The text of one test, from its first line to the next statement at the edge of the file. */
  const block = (test: string, line: number): string => { const lines = (now.text(test) ?? '').split('\n'); return lines.slice(line - 1, blockEnd(lines, line)).join('\n').trim(); };
  const blockEnd = (lines: string[], line: number): number => { for (let i = line; i < lines.length; i += 1) if (/^\S/.test(lines[i]!) && !/^[)}\]]/.test(lines[i]!)) return i; return lines.length; };
  /** Symbols that the failing test itself uses, and what those use. A method of an unknown object is not followed, so this only orders. */
  const touches = (test: string, line: number | undefined): Set<string> => {
    const lines = (now.text(test) ?? '').split('\n');
    const last = line === undefined ? lines.length : blockEnd(lines, line);
    const start = head.graph.edgesOf(test).filter((edge) => edge.to?.includes('#') && (line === undefined || (edge.ref.startLine >= line && edge.ref.startLine <= last)));
    const seen = new Set(start.map((edge) => edge.to!));
    for (const id of seen) if (seen.size < 5000) for (const edge of head.graph.outgoing(id, ['calls', 'references', 'extends', 'handles']).results) if (edge.to?.includes('#')) seen.add(edge.to);
    return seen;
  };
  interface Suspect { change: RankedChange; score: number; statement: string; ref: SourceRef | null }
  const decide = (symptom: Symptom, suspects: Suspect[], certain: boolean, make: (suspect: Suspect, status: RecordedCause['status']) => void): void => {
    suspects.sort((a, b) => b.score - a.score || (a.change.path < b.change.path ? -1 : 1));
    const alone = certain && suspects.length === 1 && symptom.onBase === 'no' && was !== null && question.changes !== null;
    for (const suspect of suspects.slice(0, 5)) make(suspect, alone ? 'supported' : 'possible');
    if (suspects.length > 5) unsure(symptom.id, `${suspects.length - 5} more changed files could have done it`);
  };
  const behaviour = async (symptom: Symptom, signature: FailureSignature, test: string): Promise<void> => {
    await now.load([test]);
    const loaded = loads(test, false);
    const used = touches(test, signature.line);
    let certain = !loaded.unsure;
    const suspects: Suspect[] = [];
    for (const change of changes) {
      const hit = reached(change).find((one) => one.path === test);
      const near = [change.path, change.previousPath].map((path) => (path ? loaded.files.get(path) : undefined)).find((distance) => distance !== undefined);
      const settings = SETTINGS.test(change.path);
      if (!hit && near === undefined && !settings) {
        // A program can read a file by a path that it puts together, and that leaves no link. So such a file stays a suspect.
        if (!/\.[cm]?[jt]sx?$/.test(change.path) && !TEXT.test(change.path)) {
          if (same('run', change) === true) { out(change.path, symptom.id, 'its content means the same in both commits'); continue; }
          certain = false;
          suspects.push({ change, score: -4, statement: 'no link leads from it to the test, and a program can read it by a path it puts together', ref: top(change.path) });
          continue;
        }
        out(change.path, symptom.id, `no link leads from it to ${test}`);
        continue;
      }
      const asText = hit?.reasons.some((one) => one.evidence === 'reads-file' || one.evidence === 'lists-directory') ?? false;
      const equal = same('run', change);
      if (equal === true && !asText) { out(change.path, symptom.id, 'it gives the same code to run in both commits'); continue; }
      if (settings && !hit && near === undefined) { certain = false; if (!pack.test(change.path)) continue; }
      if (pack.test(change.path) && !hit) { continue; }
      const names = change.symbols ?? [];
      const direct = names.some((name) => used.has(`${change.path}#${name}`) || [...used].some((id) => id.startsWith(`${change.path}#${name}.`)));
      const frame = signature.frames?.indexOf(change.path) ?? -1;
      const reason = hit?.reasons.find((one) => one.path === change.path) ?? hit?.reasons[0];
      const fresh = change.path === test && signature.line !== undefined && !(was?.text(change.previousPath ?? test) ?? '').includes(block(test, signature.line));
      const score = (fresh ? 9 : 0) + (direct ? 8 : 0) + (frame >= 0 && change.path !== test ? 6 : 0) + (asText ? 5 : 0) + (change.path === test ? 1 : 0) + (names.length && !direct && !asText ? -2 : 0) - Math.min(near ?? hit?.distance ?? 9, 9) / 10;
      suspects.push({ change, score, statement: fresh ? 'the check that fails is new or different in this commit, so either it or the code is wrong' : change.path === test ? 'the failing test is part of the change' : direct ? `the failing test leads to ${names.filter((name) => used.has(`${change.path}#${name}`)).slice(0, 3).join(', ') || names[0]}, which changed` : reason?.text ?? `${test} loads it`, ref: reason?.chain[0]?.ref ?? top(change.path) });
    }
    if (!suspects.length) unsure(symptom.id, `no changed file is known to reach ${test}`);
    decide(symptom, suspects, certain, ({ change, statement, ref }, status) => {
      const self = change.path === test;
      const one = cause({ status, mechanism: self ? 'test-changed' : 'behaviour-changed', claim: self ? `This commit changes ${test} itself.` : `${change.path} changes what ${test} checks.`, symptoms: [symptom.id], paths: [change.path], wrongIf: `${test} still fails with ${change.path} as it was`,
        because: [{ statement, ref }, ...(symptom.onBase === 'no' ? [{ statement: 'the base does not have this failure', ref: null }] : []), ...(status === 'supported' ? [{ statement: 'no other changed file can reach this test and changes what runs', ref: null }] : [])] });
      if (self) fix(one, `Read what ${test} now expects against the code it tests.`, ref, 'direction', 'A weaker test can hide a fault.');
      else fix(one, `Decide which is right: the new behaviour${change.symbols?.length ? ` of ${change.symbols.slice(0, 3).join(', ')}` : ''} in ${change.path}, or what ${test} expects.`, top(change.path), 'direction', 'Changing the test hides a real regression if the old behaviour was right.');
    });
  };
  const typed = async (symptom: Symptom): Promise<void> => {
    const place = symptom.place!;
    const { files, unsure: open } = loads(place.path, true);
    let certain = !open;
    const lineOf = (sources: Sources | null, path: string): string | null => sources?.text(path)?.split('\n')[place.startLine - 1]?.trim() ?? null;
    const written = lineOf(now, place.path);
    const kept = was?.text(changed.get(place.path)?.previousPath ?? place.path)?.split('\n').some((line) => line.trim() === written) ?? false;
    const on = new Set(head.graph.edgesOf(place.path).filter((edge) => edge.to && edge.ref.startLine <= place.startLine && place.startLine <= edge.ref.endLine).map((edge) => edge.to!));
    const suspects: Suspect[] = [];
    for (const change of changes) {
      const near = [change.path, change.previousPath].map((path) => (path ? files.get(path) : undefined)).find((distance) => distance !== undefined);
      const ambient = change.path.endsWith('.d.ts');
      if (near === undefined && !ambient) {
        if (SETTINGS.test(change.path)) { if (/tsconfig/.test(change.path)) suspects.push({ change, score: -3, statement: 'it sets how the compiler checks', ref: top(change.path) }); else certain = false; }
        else out(change.path, symptom.id, `${place.path} does not load it`);
        continue;
      }
      const self = change.path === place.path;
      if (!self && same('types', change) === true) { out(change.path, symptom.id, 'it declares the same types in both commits'); continue; }
      if (self && sameRun(change.path, was?.text(change.previousPath ?? change.path) ?? null, now.text(change.path)) === true && kept && !/\b(?:type|interface)\b/.test(now.text(change.path) ?? '')) { out(change.path, symptom.id, 'only comments or layout changed in it'); continue; }
      const direct = [...on].some((id) => id.startsWith(`${change.path}#`) && (!change.symbols || change.symbols.some((name) => id === `${change.path}#${name}` || id.startsWith(`${change.path}#${name}.`))));
      suspects.push({ change, score: (direct && !self ? 6 : 0) + (self ? (kept ? 0.5 : 7) : 0) - Math.min(near ?? 9, 9) / 10, statement: self ? 'the compiler stops in a file that changed' : direct ? 'the failing line uses a name whose definition changed' : `${place.path} gets types from it`, ref: self ? place : top(change.path) });
    }
    if (!suspects.length) unsure(symptom.id, `no changed file is known to give the type at ${place.path}:${place.startLine}`);
    decide(symptom, suspects, certain, ({ change, statement, ref }, status) => {
      const self = change.path === place.path;
      const one = cause({ status, mechanism: 'signature-changed', claim: self ? `This commit changes ${place.path}, where the compiler stops.` : `This commit changes types in ${change.path}, and ${place.path} still uses them in the old way.`, symptoms: [symptom.id], paths: [change.path], wrongIf: `the line also fails with ${change.path} as it was`,
        because: [{ statement, ref }, ...(status === 'supported' ? [{ statement: 'no other changed file gives this line other types', ref: null }] : [])] });
      fix(one, self ? `Correct the line in ${place.path}.` : `Adapt ${place.path}:${place.startLine} to the new types of ${change.path}, or keep the old form of them.`, place, 'direction', self ? 'A cast would hide the fault.' : 'Other users can compile and still behave in another way.');
      if (!self) for (const name of change.symbols ?? []) spread(`${change.previousPath ?? change.path}#${name}`, place.path);
    });
  };
  /** SQLite did not know a name. Either a migration took it away, or new code asks for what no migration makes. */
  const schemaName = (symptom: Symptom, name: string): boolean => {
    const has = (text: string | null): boolean => text !== null && new RegExp(`\\b${name}\\b`, 'i').test(text);
    const drops = (text: string | null): boolean => text !== null && new RegExp(`\\b(?:RENAME\\s+(?:COLUMN\\s+)?["\`]?${name}|DROP\\s+(?:COLUMN|TABLE|VIEW)\\s+(?:IF\\s+EXISTS\\s+)?["\`]?${name})\\b|ALTER\\s+TABLE\\s+["\`]?${name}["\`]?\\s+RENAME\\s+TO`, 'i').test(text);
    const texts = changes.map((change) => ({ change, before: was?.text(change.previousPath ?? change.path) ?? null, after: now.text(change.path) }));
    const migrations = texts.filter(({ change }) => /\.sql$/.test(change.path));
    const took = migrations.filter(({ before, after }) => (has(before) && !has(after)) || (drops(after) && !drops(before)));
    const asks = texts.filter(({ change, before, after }) => /\.(?:sql|[cm]?[jt]sx?)$/.test(change.path) && has(after) && !has(before));
    const found = took.length ? took : asks;
    // A migration of this commit that does not name it could be the one that should have made it.
    const alone = found.length === 1 && symptom.onBase === 'no' && (took.length > 0 || migrations.every(({ change }) => change === found[0]!.change));
    for (const { change } of found) {
      const one = cause({ status: alone ? 'supported' : 'possible', mechanism: 'name-not-in-schema', claim: took.length ? `${change.path} takes ${name} out of the schema, and a query still names it.` : `${change.path} asks for ${name}, which the schema does not have at that point.`, symptoms: [symptom.id], because: [{ statement: `SQLite does not know ${name}`, ref: symptom.place }, { statement: took.length ? 'the change removes or renames it here' : 'the name is new in this file', ref: top(change.path) }], paths: [change.path], wrongIf: `the schema that the test builds has ${name}` });
      fix(one, took.length ? `Change every query that names ${name} together with ${change.path}, or keep the old name.` : `Correct the name in ${change.path}, or add a migration that makes it.`, top(change.path), 'direction', took.length ? 'The old Worker can still be running when the migration is applied.' : 'A new column needs a value for the rows that exist.');
      if (took.length) for (const path of paths) if (/\.[cm]?[jt]sx?$/.test(path) && has(now.text(path)) && !affected.has(path)) affected.set(path, `names ${name}`);
    }
    return alone;
  };

  // Errors of loading and compiling come first, because a test that cannot load fails as well.
  const order1 = [...open()].sort((a, b) => Number(a.code === 'assertion') - Number(b.code === 'assertion') || Number(a.id.slice(1)) - Number(b.id.slice(1)));
  const loadErrors = new Map<string, string>(); // file -> symptom
  for (const symptom of order1) {
    const signature = given.get(symptom.id)!;
    const code = symptom.code === 'ts-error' ? symptom.subject.split(' ')[0]! : '';
    if (symptom.code === 'ts-error' && symptom.place) {
      let found = false;
      if (LOST.has(code)) for (const { written, module, names } of await importsAt(symptom.place.path, symptom.place.startLine)) {
        if (module === null || module.startsWith('pkg:')) found = (written.startsWith('.') ? await gone(symptom, symptom.place.path, written, null, null) : await undeclared(symptom, written, symptom.place.path)) || found;
        else for (const name of names) found = await gone(symptom, symptom.place.path, written, module, name) || found;
      }
      if (!found) await typed(symptom);
    } else if (symptom.code === 'module-not-found' || symptom.code === 'bundle-error') {
      const [, name, module, from] = /^(\S+?)(?: of (\S+))?(?: from (\S+))?$/.exec(symptom.subject) ?? [];
      const at = from ? locate(from) : null;
      if (at) loadErrors.set(at, symptom.id);
      if (!name) continue;
      if (symptom.code === 'bundle-error' && module) {
        const file = locate(module);
        const user = at ?? (file ? base?.graph.usersOf(`${file}#${name}`).results.find((use) => now.entry(use.path))?.path : undefined);
        if (file && user) { const written = head.graph.edgesOf(user).find((edge) => edge.kind === 'imports' && edge.to === file)?.label ?? ''; if (await gone(symptom, user, written, file, name)) continue; }
      } else if (at) {
        const bare = !name.startsWith('.') && !paths.includes(name) && !name.includes('/src/') && !/\.[cm]?[jt]sx?$/.test(name);
        const written = head.graph.edgesOf(at).find((edge) => edge.kind === 'imports' && edge.resolution === 'unresolved' && (edge.label === name || posix.join(posix.dirname(at), edge.label) === name))?.label;
        if (written ? await gone(symptom, at, written, null, null) : bare && await undeclared(symptom, name, at)) continue;
      } else if (await undeclared(symptom, name, null)) continue;
    } else if (symptom.code === 'install-error' || symptom.code === 'audit-finding') versions([symptom.id]);
    else if (symptom.code === 'migration-identity' || symptom.code === 'migration-edited' || symptom.code === 'migration-apply') migrations(symptom);
    else if (symptom.code === 'assertion') {
      const test = symptom.place?.path ?? null;
      if (!test) { unsure(symptom.id, 'the failing test is not a file of this commit'); continue; }
      // A file of the test that fails before any test runs, and loads a file that could not be loaded.
      const broken = signature.line === undefined ? [...loads(test, false).files.keys()].map((path) => loadErrors.get(path)).filter((id) => id !== undefined) : [];
      const why = causes.filter((one) => one.symptoms.some((id) => broken.includes(id)));
      if (why.length) { for (const one of why) one.symptoms.push(symptom.id); continue; }
      if (signature.missing && schemaName(symptom, signature.missing)) continue;
      await behaviour(symptom, signature, test);
      if (causes.some((one) => one.symptoms.includes(symptom.id) && one.paths.some(isMigration))) readers([symptom.id]);
      versions([symptom.id]);
    } else if ((symptom.code === 'http-mismatch' || symptom.code === 'version-mismatch') && question.schema) readers([symptom.id]);
  }
  // Drift between what is planned and what the database says it has run. Which of the two is right is not known here.
  const { migration } = input;
  if (migration?.candidateDigest && migration.ledgerDigest && migration.candidateDigest !== migration.ledgerDigest) {
    if (!migrations(null)) unsure('migration', 'the ledger of the database and the files of this commit disagree, and no migration changed here');
    else unsure('migration', 'the ledger of the database and the files of this commit disagree. Read the ledger before choosing which one is right');
  }
  if (question.release && question.release.verdict === 'failed') {
    const suspects = question.release.suspects.filter((one) => one.basis === 'touches-stage').slice(0, 5);
    for (const suspect of suspects) cause({ status: 'possible', mechanism: 'release-window', claim: `Commit ${suspect.commit.slice(0, 12)} touches what the stage "${question.release.failedStage}" uses, and came after the last good release.`, symptoms: symptoms.filter((one) => ['http-mismatch', 'version-mismatch', 'publish-refused', 'migration-apply', 'admission-refused'].includes(one.code)).map((one) => one.id), because: [{ statement: `the last good release is ${question.release.lastGood ?? 'not known'}`, ref: null }], paths: suspect.paths, wrongIf: 'the stage already failed before this commit' });
    for (const item of question.release.unknowns) unsure('release', item);
  }

  // A supported cause of a symptom leaves the other guesses about it out.
  const held = causes.filter((one) => one.status === 'supported' || !one.symptoms.length || one.symptoms.some((id) => !causes.some((other) => other.status === 'supported' && other.symptoms.includes(id))));
  // A file that is shown to cause one failure is the first to look at for the others.
  const shown = new Set(held.filter((one) => one.status === 'supported').flatMap((one) => one.paths));
  held.sort((a, b) => Number(b.status === 'supported') - Number(a.status === 'supported') || Number(b.paths.some((path) => shown.has(path))) - Number(a.paths.some((path) => shown.has(path))) || b.symptoms.length - a.symptoms.length || Number(a.id.slice(1)) - Number(b.id.slice(1)));
  const names = new Map(held.map((one, index) => [one.id, `c${index + 1}`]));
  const listed = held.map((one) => ({ ...one, id: names.get(one.id)! }));
  const unexplained = symptoms.filter((one) => !listed.some((known) => known.symptoms.includes(one.id))).map((one) => one.id);

  for (const symptom of symptoms) if (symptom.onBase === 'not-read' && listed.some((one) => one.symptoms.includes(symptom.id) && one.paths.length)) unsure(symptom.id, 'the base was not read, so the failure may be older than this change');
  for (const receipt of diagnosis.missingReceipts) unsure('evidence', `not read: ${receipt}`);
  if (!base) unsure('source', 'the base has no graph here, so what changed in meaning is not known');
  if (question.changes === null) unsure('source', 'the changed files were not read');
  if (!input.signatures.length && diagnosis.verdict !== 'nothing-failed') unsure('evidence', 'no error line was given, so only the failed step is known');
  if (listed.filter((one) => one.status === 'possible').length > 1 && !listed.some((one) => one.status === 'supported')) unsure('cause', 'more than one change fits. Test them one at a time');

  const failing = [...new Set(symptoms.filter((one) => one.code === 'assertion' && one.place).map((one) => one.place!.path))].sort();
  const relevant = changes.filter((change) => listed.some((one) => one.paths.includes(change.path)));
  const order = relevant.length ? rankTests(head.graph, relevant, base ? { before: base.graph } : {}).first.filter((one) => !failing.includes(one.path)).slice(0, 10) : [];
  const digest = (value: unknown): Digest => digestOf(value);
  const body: Omit<DiagnosisRecord, 'digest'> = {
    schemaVersion: DIAGNOSIS_RECORD, repository: input.repository, head: input.headSha, base: input.baseSha,
    inputs: { diagnosis: diagnosis.inputDigest, classifier: diagnosis.classifierVersion, headGraph: head.graph.info().digest, baseGraph: base?.graph.info().digest ?? null, changes: digest(question.changes), schema: question.schema?.digest ?? null },
    verdict: diagnosis.verdict, kind, symptoms, causes: listed, ruledOut, unexplained,
    affected: [...affected].map(([path, why]) => ({ path, why })).sort((a, b) => (a.path < b.path ? -1 : 1)),
    fixes: fixes.filter((one) => names.has(one.cause)).map((one) => ({ ...one, cause: names.get(one.cause)! })),
    tests: { failing, first: order.map((one) => ({ path: one.path, why: one.reasons[0]?.text ?? '' })), scope: 'full-suite' },
    uncertainty, nextStep: diagnosis.nextStep,
  };
  return { ...body, digest: digestOf(body) };
}
