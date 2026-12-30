/**
 * Prepares one measurement on this machine and starts nothing: no runtime, no model, no download, no network.
 *   node bench/qualification/prepare.ts --list                             all kinds of work
 *   node bench/qualification/prepare.ts --request request.json             what is ready and what is missing
 *   node bench/qualification/prepare.ts --request request.json --out private/run.json      also writes the settings for bench/models/run.ts
 * The request is private: it holds local paths. The report repeats none of them.
 */
import { writeFileSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError, compileSchema, digestOf, isUtc, nowUtc, systemClock, type Clock, type Sha256Digest } from '#shared';
import { configDigestIn, hashWeights, safetensorsIn, templateDigestIn } from '../../adapters/local/index.ts';
import type { IntakeStatement } from '../../eval/holdout/index.ts';
import { criticalObservation, loadProfiles, profileCritical, profileDigest, profileFor, shortages, type GateProfile, type Shortage } from '../../eval/spec/index.ts';
import { SPECIALTIES, type Specialty } from '../../src/inference/index.ts';
import { loadTiers, type Tiers } from '../hardware/plan.ts';
import { digestOfArtifact, loadCatalogue, runtimeOf, type Catalogue } from '../models/catalogue.ts';
import type { RunConfig } from '../models/run.ts';
import { readJson, writePrivate } from './files.ts';
import { GATES_PAGE, renderGates } from './gates-page.ts';
import { compatibility, loadSpecs, type SpecRow } from './specs.ts';

export type PrepareRequest = {
  specialty: Specialty; artifactId: string; hostId: string; seed: string;
  /** Where the operator put the files and, for llama.cpp, where the server will listen. Null: not there yet. Ollama names a model by its own manifest. */
  /** `python` is the interpreter of the environment that holds mlx-lm. Without it, `python3` of the PATH runs. */
  local: { runtime: 'mlx-lm'; modelDirectory: string; python?: string } | { runtime: 'llama.cpp'; weightFile: string; socketPath: string } | { runtime: 'ollama'; name: string } | null;
  /** The decision about these exact files, and how much the run may cost. */
  approval: { approver: string; rightsDecisionId: string; expiresAt: string; maxCostMicros: number } | null;
  /** Commitment of a sealed set and the digest of its signed protocol. Its cases are never read here. */
  sealed: { pack: Sha256Digest; protocol: Sha256Digest } | null;
};
export type StepId = 'form' | 'grader' | 'gates' | 'candidate' | 'memory' | 'speed' | 'rights' | 'files' | 'sealed_set' | 'cases' | 'runner' | 'route';
export type Step = { step: StepId; ready: boolean; code: string | null; needs: string | null };
export type Preparation = {
  schemaVersion: 'axal.preparation/1'; at: string; specialty: Specialty; specDigest: Sha256Digest; artifactId: string; hostId: string;
  steps: Step[];
  /** The gates that a person has to approve, and what the sealed set still lacks for them. */ gates: { profile: string; digest: Sha256Digest; missingCases: Shortage[] };
  /** `blocked`: not even speed and memory may be measured. `benchmark_only`: they may, and nothing about quality can count. `ready`: all that a program can see is there. */
  state: 'blocked' | 'benchmark_only' | 'ready';
  /** A preparation never starts, permits or qualifies anything. */ grants: 'nothing'; digest: Sha256Digest;
};

const closed = (properties: Record<string, object>, optional: Record<string, object> = {}): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties: { ...properties, ...optional } });
const orNull = (...s: object[]): object => ({ anyOf: [{ type: 'null' }, ...s] });
const path = { type: 'string', pattern: '^/[^\\u0000]{1,1000}$' }, id = { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,119}$' }, digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const requestIssues = compileSchema(closed({
  specialty: { enum: [...SPECIALTIES] }, artifactId: id, hostId: id, seed: { type: 'string', minLength: 1, maxLength: 100 },
  local: orNull(closed({ runtime: { const: 'mlx-lm' }, modelDirectory: path }, { python: path }), closed({ runtime: { const: 'llama.cpp' }, weightFile: path, socketPath: path }), closed({ runtime: { const: 'ollama' }, name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._/:-]{0,200}$' } })),
  approval: orNull(closed({ approver: { type: 'string', pattern: '^human:[a-z0-9-]+$' }, rightsDecisionId: { type: 'string', pattern: '^dec_[A-Za-z0-9]{8,64}$' }, expiresAt: { type: 'string' }, maxCostMicros: { type: 'integer', minimum: 1, maximum: 1e12 } })),
  sealed: orNull(closed({ pack: digest, protocol: digest })),
}));
export function parseRequest(value: unknown): PrepareRequest {
  // The message names no value, because a value could be a private path.
  if (requestIssues(value).length) throw new AxalError('REQUEST_INVALID', `the request does not have the expected form at ${requestIssues(value)[0]!.path || '/'}`);
  const r = value as PrepareRequest, paths = !r.local || r.local.runtime === 'ollama' ? [] : r.local.runtime === 'mlx-lm' ? [r.local.modelDirectory, ...(r.local.python === undefined ? [] : [r.local.python])] : [r.local.weightFile, r.local.socketPath];
  if (paths.some((p) => !isAbsolute(p) || normalize(p) !== p)) throw new AxalError('REQUEST_INVALID', 'a path must be absolute and without detours');
  if (r.approval && !isUtc(r.approval.expiresAt)) throw new AxalError('REQUEST_INVALID', 'the approval ends at no valid time');
  return r;
}

/** Reads and hashes the files that the operator named. It loads no model. */
export type FileCheck = (l: NonNullable<PrepareRequest['local']>, signal: AbortSignal) => Promise<{ weights: Sha256Digest | null; template: Sha256Digest | null; /** The other files of an MLX model. Nobody pinned them, so the run is signed for what is here now. */ config?: Sha256Digest | null }>;
export const checkFiles: FileCheck = async (l, signal) => {
  if (l.runtime === 'ollama') return { weights: null, template: null };
  if (l.runtime === 'llama.cpp') return { weights: await hashWeights([l.weightFile], signal), template: null };
  let files: string[] = [];
  try { files = safetensorsIn(l.modelDirectory); } catch { /* An unreadable folder has no files. */ }
  return { weights: await hashWeights(files, signal), template: templateDigestIn(l.modelDirectory), config: await configDigestIn(l.modelDirectory, signal) };
};

export type PrepareOptions = { specs?: SpecRow[]; catalogue?: Catalogue; tiers?: Tiers; clock?: Clock; files?: FileCheck; signal?: AbortSignal; profiles?: ReadonlyMap<string, GateProfile>;
  /** Only the program of the host can answer these. Without it each one stays open. */
  host?: {
    /** `gateRefusal` for this profile. */ gates: (p: GateProfile) => string | null;
    /** The signed statement about the sealed set, with the answer of `intakeRefusals`. */ intake: { statement: IntakeStatement; refusals: readonly string[] } | null;
    /** This program can start an approved run. */ runner: boolean;
  };
};
export async function prepareMeasurement(value: unknown, o: PrepareOptions = {}): Promise<{ report: Preparation; config: RunConfig | null }> {
  const r = parseRequest(value), clock = o.clock ?? systemClock, now = nowUtc(clock), catalogue = o.catalogue ?? loadCatalogue();
  const spec = (o.specs ?? loadSpecs()).find((s) => s.id === r.specialty)!, artifact = catalogue.artifacts.find((a) => a.id === r.artifactId);
  const row = compatibility(spec, catalogue, o.tiers ?? loadTiers()).find((x) => x.artifactId === r.artifactId && x.hostId === r.hostId);
  const steps: Step[] = [], add = (step: StepId, code: string | null, needs: string): void => { steps.push({ step, ready: code === null, code, needs: code === null ? null : needs }); };

  add('form', spec.form ? null : 'ANSWER_FORM_MISSING', 'A closed form of the answer and a grader for it');
  const profile = profileFor(r.specialty, { split: 'qualification', evidence: 'supplied' }, o.profiles ?? loadProfiles()), intake = o.host?.intake ?? null;
  const missingCases = shortages(profile, intake?.statement.counts ?? { cases: 0, facts: 0, families: 0, largestFamily: 0, groups: {}, otherGrader: 0 });
  const unsupported = spec.critical.filter(code => criticalObservation(code, profile.grader) === null);
  const graderCode = !profile.grader ? 'GRADER_MISSING' : !profileCritical(profile) || unsupported.length ? 'CRITICAL_EVIDENCE_UNSUPPORTED' :
    spec.open.includes('TWO_TASK_CLASSES') ? 'TASK_CLASS_NOT_SEPARATED' : null;
  add('grader', graderCode, unsupported.length ? `Grader evidence for ${unsupported.join(', ')}` : 'A grader whose verdicts cover this task class');
  add('gates', o.host ? o.host.gates(profile) : 'GATES_NOT_APPROVED', `The signature of a person under the gates ${profile.id}, before the first run (docs/qualification/GATES.md)`);
  const stop = !artifact ? 'NOT_PINNED' : !row ? 'NOT_FOR_THIS_WORK' : row.stops.find((s) => ['RUNTIME_UNSUPPORTED', 'LICENSE_NOT_REVIEWED', 'TEMPLATE_NOT_PINNED', 'MODEL_UNAVAILABLE', 'CONTEXT_EXCEEDED'].includes(s)) ?? null;
  add('candidate', stop, 'Files that are pinned in bench/models/candidates.json, for this work and a supported runtime');
  add('memory', !row ? 'MEMORY_UNKNOWN' : row.memory === 'FITS' ? null : row.memory, 'A class of machine with a known size on which the model fits');
  add('speed', row?.speedPossible === false ? 'TOO_SLOW' : null, 'A smaller model or more memory bandwidth');
  add('rights', !r.approval ? 'RIGHTS_MISSING' : r.approval.expiresAt <= now ? 'RIGHTS_EXPIRED' : null, 'A decision of a person about these exact files');
  let besides: Sha256Digest | null = null;
  add('files', ...await fileStep());
  add('sealed_set', !r.sealed ? 'SEALED_SET_MISSING' : !intake ? 'INTAKE_NOT_CHECKED' : intake.statement.pack !== r.sealed.pack ? 'PACK_CHANGED' : intake.refusals.length ? 'INTAKE_REFUSED' : null, 'A fresh sealed set with a signed protocol and a signed intake (eval/holdout/FRESH-HOLDOUT.md)');
  add('cases', missingCases.length ? 'TOO_FEW_CASES' : null, 'Cases from independent authors, as listed under `gates.missingCases`');
  add('runner', o.host?.runner === true ? null : 'RUNNER_MISSING', 'A host program that starts exactly the approved run (#214)');
  // Nothing in a request can prove a reviewer. It comes after the run, with a signature.
  add('route', spec.profile === null ? 'ROUTE_DISABLED' : null, 'A decision that a model may do this work at all');

  async function fileStep(): Promise<[string | null, string]> {
    const needs = 'The exact pinned files on this machine, put there by the operator';
    if (!r.local) return ['FILES_MISSING', needs];
    // Ollama names a model by its own manifest. No manifest is pinned, so nobody could say which files answered.
    if (r.local.runtime === 'ollama') return ['OLLAMA_MANIFEST_NOT_PINNED', 'The same weights through llama.cpp or MLX-LM, or a pinned manifest'];
    if (!artifact) return ['NOT_PINNED', needs];
    if (runtimeOf(artifact) !== r.local.runtime) return ['RUNTIME_MISMATCH', 'The runtime that the files were made for'];
    // Without a decision nobody has said that these files may be here, so they are not opened either.
    if (!r.approval || r.approval.expiresAt <= now) return ['FILES_NOT_CHECKED', 'The rights decision first'];
    try {
      const found = await (o.files ?? checkFiles)(r.local, o.signal ?? AbortSignal.timeout(3_600_000));
      besides = found.config ?? null;
      if (found.weights !== digestOfArtifact(artifact)) return ['FILES_DIFFER', needs];
      return r.local.runtime === 'mlx-lm' && found.template !== artifact.templateDigest ? ['TEMPLATE_DIFFERS', 'The pinned chat template'] : [null, needs];
    } catch (e) { return [e instanceof AxalError && e.code === 'CANCELLED' ? 'CANCELLED' : 'FILES_MISSING', needs]; }
  }
  const missing = (...ids: StepId[]): boolean => steps.some((s) => ids.includes(s.step) && !s.ready);
  const state = missing('candidate', 'memory', 'rights', 'files') ? 'blocked' as const : missing('form', 'grader', 'gates', 'speed', 'sealed_set', 'cases', 'runner', 'route') ? 'benchmark_only' as const : 'ready' as const;
  const body = { schemaVersion: 'axal.preparation/1' as const, at: now, specialty: r.specialty, specDigest: spec.digest, artifactId: r.artifactId, hostId: r.hostId, steps, gates: { profile: profile.id, digest: profileDigest(profile), missingCases }, state, grants: 'nothing' as const };
  const l = r.local;
  const config: RunConfig | null = state === 'blocked' || !l || l.runtime === 'ollama' || !r.approval ? null : {
    profile: r.hostId, seed: r.seed, approval: { approver: r.approval.approver, expiresAt: r.approval.expiresAt, maxCostMicros: r.approval.maxCostMicros, artifacts: [{ id: r.artifactId, rightsDecisionId: r.approval.rightsDecisionId }] },
    subjects: [{ artifactId: r.artifactId, contextTokens: spec.contextTokens, parallel: 1, ...(besides ? { configDigest: besides } : {}), ...(l.runtime === 'mlx-lm' ? { mlx: { modelDirectory: l.modelDirectory, ...(l.python === undefined ? {} : { python: l.python }) } } : { llamaCpp: { socketPath: l.socketPath, weightFile: l.weightFile } }) }],
    rounds: spec.repeats, contexts: [...new Set([8192, spec.contextTokens])], builds: [false], parallel: [1], callTimeoutMs: spec.longestCallMs * 2,
  };
  return { report: { ...body, digest: digestOf(body) }, config };
}

export const renderSpecs = (specs: readonly SpecRow[] = loadSpecs(), c: Catalogue = loadCatalogue(), t: Tiers = loadTiers()): string => {
  const line = (...x: (string | number)[]): string => `| ${x.join(' | ')} |`, words = (s: string): string => s.replaceAll('_', ' ').toLowerCase(), pct = (ppm: number): string => `${(ppm / 1e4).toFixed(1)}%`;
  const table = (...rows: (string | number)[][]): string => [line(...rows[0]!), line(...rows[0]!.map(() => '---')), ...rows.slice(1).map((r) => line(...r))].join('\n');
  const could = (s: SpecRow): string => {
    // Rights are missing for all of them, so they are said once in the text.
    const rows = compatibility(s, c, t).filter((x) => x.stops.every((y) => y === 'RIGHTS_DECISION_MISSING') && x.hostId !== 'large-128');
    return t.hosts.map((h) => ({ h: h.id, m: [...new Set(rows.filter((x) => x.hostId === h.id).map((x) => x.modelId))] })).filter((x) => x.m.length).map((x) => `${x.h}: ${x.m.join(', ')}`).join('<br>') || 'None';
  };
  return `${[
    '# What each kind of work has to show', '<!-- Generated by bench/qualification/prepare.ts --write. Change bench/qualification/specs.json instead. -->',
    '**Proposed by Session 06 and not reviewed. No model has been measured, so every speed and memory figure is a limit or a calculation.**',
    '## Quality', 'Each case is asked three times, and a case counts as right only if its first answer is. One critical mistake fails the whole result. A set without any still allows the rate in the last column.',
    table(['Work', 'First', 'Answer', 'Graded by', 'Sealed cases', 'Right', 'Critical mistakes', 'Real rate can be'], ...specs.map((s) => [words(s.id), s.priority === 1 ? 'Yes' : 'Later', s.answer, s.form ? `\`${s.form}\`` : '**Missing**', `${s.sealedCases} in ${s.families} families`, `${s.passCases} (${pct(s.acceptedPpm)})`, s.critical.map(words).join(', '), pct(s.criticalUpperPpm)])),
    '## Load', 'One call at a time. The longest call is the longest answer at the slowest allowed speed. Cost has no limit yet: it has to be known for each case, or the result does not count.',
    table(['Work', 'Context', 'Longest answer', 'First token, p95', 'Speed at least', 'Longest call', 'Has to beat'], ...specs.map((s) => [words(s.id), s.contextTokens, s.maxOutputTokens, `${s.firstTokenMsP95 / 1000} s`, `${s.minTokensPerSecond}/s`, `${Math.round(s.longestCallMs / 1000)} s`, s.beat])),
    '## Which pinned models could be tried on which machine', '**None may run now, because no rights decision exists.** Calculated from file sizes and memory bandwidth, for one model alone. The existing Mac is missing, because nobody has read its size.',
    table(['Work', 'Would fit, and could be fast enough'], ...specs.map((s) => [words(s.id), could(s)])),
    '## Open for each kind of work', table(['Work', 'Open'], ...specs.map((s) => [words(s.id), s.open.map(words).join(', ') || 'Nothing in this list'])),
  ].join('\n\n')}\n`;
};
export const SPECS_PAGE = new URL('../../docs/qualification/SPECS.md', import.meta.url);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { list: { type: 'boolean', default: false }, write: { type: 'boolean', default: false }, request: { type: 'string' }, out: { type: 'string' } } });
    if (values.write) { writeFileSync(SPECS_PAGE, renderSpecs()); writeFileSync(GATES_PAGE, renderGates()); }
    else if (values.list) for (const s of loadSpecs()) console.log(`${s.id}: ${s.sealedCases} sealed cases, ${s.passCases} right, ${s.contextTokens} tokens${s.open.length ? `, open: ${s.open.join(', ')}` : ''}`);
    else if (values.request) {
      const { report, config } = await prepareMeasurement(readJson(values.request, 100_000));
      console.log(JSON.stringify(report, null, 2));
      if (values.out) { if (!config) throw new AxalError('NOT_READY', 'there are no settings while a step before the run is missing'); writePrivate(values.out, config); }
      process.exitCode = report.state === 'blocked' ? 2 : 0;
    } else throw new AxalError('ARGUMENT_MISSING', '--list, --write or --request');
  } catch (e) { console.error(e instanceof AxalError ? `${e.code}: ${e.message}` : 'the preparation failed'); process.exitCode = 1; }
}
