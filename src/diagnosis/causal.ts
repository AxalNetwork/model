/**
 * Which cause explains one failed check, and which it cannot be (#136).
 *
 * `diagnose` names the kind of failure from its symptom. Two failures with the same symptom can have different causes,
 * so this module weighs the causes against each other. Each cause has conditions that must all be seen, and
 * observations that rule it out. It is `supported` only when all its conditions are seen. Else it stays `possible`, and
 * the answer names what is missing and the one record whose reading would part the most causes.
 *
 * Something that happened shortly before a failure is listed under `coincidences`. It is never a cause because of its time.
 */
import { AxalError, digestOf } from '#shared';
import type { CommitSha, Digest } from '../mirror/index.ts';
import type { DiagnosisInput, FailureSignature } from './contract.ts';

export const CAUSAL_SCHEMA = 'axal.causal-answer/1' as const;
export const CAUSAL_VERSION = 'causal/4';

export interface FailedRun { repository: string; commit: CommitSha; base: CommitSha | null; runId: number; attempt: number; failedAt: string }
export type Part = 'change' | 'dependencies' | 'configuration' | 'deployment';
export type Fact =
  /** What a tool reported in the failed attempt. */
  | { kind: 'symptom'; code: FailureSignature['code']; subject: string }
  /** What became of the failed job. */
  | { kind: 'job'; state: 'never-started' | 'runner-lost' | 'ran' }
  /** The commit that the failed attempt really had on disk. */
  | { kind: 'checkout'; sha: CommitSha }
  /** Another run of the same check: on the base, on this commit (another run or attempt), or on a change that shares nothing with it, at about the same time. */
  | { kind: 'same-check'; on: 'base' | 'this-commit' | 'unrelated-change'; result: 'passed' | 'failed-same' | 'failed-other' | 'unfinished' }
  /** A run that is the failed one with only this part put back. */
  | { kind: 'without'; part: Part; result: 'passed' | 'failed-same' | 'failed-other' }
  /** This part of the failed run beside the last run that passed. */
  | { kind: 'compared'; part: 'source' | 'dependencies' | 'configuration'; result: 'same' | 'changed' }
  /** Whether this commit's build came out. */
  | { kind: 'artifact'; result: 'built' | 'not-built' }
  /** The database's list of applied migrations beside the files of this commit: equal, some still to come, or something that the files do not have. */
  | { kind: 'ledger'; result: 'matches' | 'behind' | 'has-other' }
  /** Something that happened elsewhere, and whether the failed check depends on it. */
  | { kind: 'event'; what: 'deployment' | 'configuration' | 'incident'; name: string; reaches: 'yes' | 'no' | 'unknown' };
export type Observation = Fact & { id: string; /** When it happened, not when it was read. */ at: string; commit: CommitSha | null; run: { id: number; attempt: number } | null };

export type CausalCause =
  | 'source-defect' // this commit's own change
  | 'inherited-failure' // the base fails in the same way
  | 'dependency-incompatibility'
  | 'infrastructure' // no runner, a lost runner, or a service that the run needs
  | 'unstable-check' // the same commit gives both results
  | 'stale-checkout' // the run had another commit on disk
  | 'migration-drift' // the database has a migration that this commit does not
  | 'configuration-regression'
  | 'release-step' // built, and refused when it was released
  | 'other-deployment'; // something else that was deployed, which this check depends on
export type Look = 'symptom' | 'job' | 'checkout' | 'base-run' | 'other-attempt' | 'unrelated-run' | 'dependencies' | 'configuration' | 'source' | 'artifact' | 'ledger' | `without-${Part}` | 'event';
export interface Alternative {
  cause: CausalCause; status: 'supported' | 'possible' | 'ruled-out'; claim: string;
  /** Observations for it and against it. */
  for: string[]; against: string[];
  /** Records that would support it, or rule it out. */
  missing: Look[];
}
export interface CausalAnswer {
  schemaVersion: typeof CAUSAL_SCHEMA; version: string; failed: FailedRun; asOf: string;
  verdict: 'supported' | 'open';
  /** Only when `verdict` is `supported`. */
  cause: CausalCause | null;
  alternatives: Alternative[];
  /** One record to read. Reading starts nothing: whether to run something again is for a person to decide. */
  next: { read: Look; what: string; parts: CausalCause[] } | null;
  coincidences: { id: string; name: string; why: string }[];
  /** Two records that say opposite things. Neither is used. */
  conflicts: { about: Look; ids: string[] }[];
  notUsed: { id: string; why: string }[];
  digest: Digest;
}

const WHAT: Record<Look, string> = {
  symptom: 'the failure lines of the failed attempt', job: 'the job record of the failed attempt: whether a runner took it, and whether it was lost', checkout: 'the commit that the checkout step of this attempt reports',
  'base-run': 'the finished run of the same check on the base commit', 'other-attempt': 'another attempt or run of the same check on this commit, if there is one', 'unrelated-run': 'the same check on an unrelated change at about the same time',
  dependencies: 'the lockfile digest of this run and of the last one that passed', configuration: 'the names and digests of the settings of this run and of the last one that passed', source: 'the tree digest of this run and of the last one that passed',
  artifact: 'whether the build of this commit left an artifact', ledger: 'the names of the applied migrations beside the files of this commit',
  'without-change': 'a run with only this change taken out, if there is one', 'without-dependencies': 'a run with only the earlier dependencies, if there is one', 'without-configuration': 'a run with only the earlier configuration, if there is one', 'without-deployment': 'a run after only that deployment was taken back, if there is one',
  event: 'whether the failed check depends on what was deployed',
};
/** Cheap and exact records first. A run that may not exist comes last. */
const ORDER: Look[] = ['job', 'symptom', 'checkout', 'base-run', 'artifact', 'ledger', 'dependencies', 'source', 'configuration', 'other-attempt', 'unrelated-run', 'event', 'without-change', 'without-dependencies', 'without-configuration', 'without-deployment'];

/** The tool reads files and says the same each time. */
const EXACT = new Set<string>(['ts-error', 'module-not-found', 'bundle-error', 'migration-identity', 'migration-edited', 'secret-finding']);
const MIGRATION = new Set<string>(['migration-identity', 'migration-edited', 'migration-apply']);
const OUTSIDE = new Set<string>(['runner-lost', 'no-space', 'registry-unreachable']);
/** Can come from the code and from the machine. */
const UNCLEAR = new Set<string>(['out-of-memory', 'timeout', 'exit-nonzero']);
const PACKAGES = new Set<string>(['install-error', 'audit-finding', 'module-not-found', 'ts-error', 'bundle-error', 'assertion']);
/** Often gone at the next attempt, so one run that passes with something put back proves little. */
const FICKLE = new Set<string>(['assertion', ...OUTSIDE, ...UNCLEAR]);
const RELEASE = new Set<string>(['publish-refused', 'admission-refused']);
const RUNNING = new Set<string>(['http-mismatch', 'version-mismatch']);

const CLAIM: Record<CausalCause, string> = {
  'source-defect': 'This commit changed something, and the check fails because of it.', 'inherited-failure': 'The commit it is based on fails in the same way.', 'dependency-incompatibility': 'A package that changed does not fit.',
  infrastructure: 'The machine or a service that the run needs was not there. The run says nothing about the commit.', 'unstable-check': 'The same commit passes and fails. Why it is not stable is not known.', 'stale-checkout': 'The run had another commit on disk. It says nothing about this one.',
  'migration-drift': 'The database has a migration that this commit does not have.', 'configuration-regression': 'A setting changed, and the check fails because of it.', 'release-step': 'The build came out, and the release was refused.', 'other-deployment': 'Something else was deployed that this check depends on.',
};

/** Seen, seen to be otherwise, or not known, with the observations that say so. */
interface Seen { is: true | false | null; ids: string[]; look: Look[] }
const all = (...parts: Seen[]): Seen => {
  const no = parts.find((part) => part.is === false);
  if (no) return no;
  return { is: parts.every((part) => part.is === true) ? true : null, ids: parts.flatMap((part) => part.ids), look: parts.filter((part) => part.is === null).flatMap((part) => part.look) };
};
const any = (...parts: Seen[]): Seen => {
  const yes = parts.find((part) => part.is === true);
  if (yes) return yes;
  return { is: parts.every((part) => part.is === false) ? false : null, ids: parts.flatMap((part) => part.ids), look: parts.filter((part) => part.is === null).flatMap((part) => part.look) };
};
const not = (part: Seen): Seen => ({ ...part, is: part.is === null ? null : !part.is });

export function explainFailure(question: { failed: FailedRun; asOf: string; observations: readonly Observation[] }): CausalAnswer {
  const { failed, asOf } = question;
  const [end, moment] = [Date.parse(asOf), Date.parse(failed.failedAt)];
  if (!Number.isFinite(end) || !Number.isFinite(moment) || moment > end) throw new AxalError('CAUSAL_TIME', 'the failure must have a time that is not after the question');
  const notUsed: CausalAnswer['notUsed'] = [];
  const coincidences: CausalAnswer['coincidences'] = [];
  const used = new Map<string, Observation>();
  // The order in which records arrive says nothing, so they are read in the order of their names.
  for (const item of [...question.observations].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : digestOf(a) < digestOf(b) ? -1 : 1))) {
    const { id: _id, ...content } = item;
    const why = reject(item, failed, end);
    if (why) { notUsed.push({ id: item.id, why }); continue; }
    if (item.kind === 'event') {
      const late = Date.parse(item.at) >= moment;
      if (late || item.reaches !== 'yes') { coincidences.push({ id: item.id, name: item.name, why: late ? 'it came after the failure' : item.reaches === 'no' ? 'the check does not depend on it' : 'only its time is near' }); if (late || item.reaches === 'no') continue; }
    }
    // A list of migrations that was read after a later release says nothing about the moment of the failure.
    const between = item.kind === 'ledger' ? question.observations.find((other) => other.kind === 'event' && other.what === 'deployment' && other.reaches !== 'no' && Date.parse(other.at) >= moment && Date.parse(other.at) <= Date.parse(item.at)) : undefined;
    if (between) { notUsed.push({ id: item.id, why: `it was read after ${between.id}, which can have changed it` }); continue; }
    const key = digestOf(content);
    if (used.has(key)) notUsed.push({ id: item.id, why: `the same as ${used.get(key)!.id}` }); else used.set(key, item);
  }
  const seen = [...used.values()];
  const conflicts: CausalAnswer['conflicts'] = [];
  const pick = <K extends Fact['kind']>(kind: K, test: (item: Extract<Observation, { kind: K }>) => boolean = () => true) => seen.filter((item): item is Extract<Observation, { kind: K }> => item.kind === kind && test(item as never));
  /** One value for one question. Opposite records leave it open. */
  const value = <T extends string>(look: Look, items: { id: string }[], read: (item: never) => T): ((want: T) => Seen) => {
    const values = new Set(items.map((item) => read(item as never)));
    const ids = items.map((item) => item.id);
    if (values.size > 1) conflicts.push({ about: look, ids });
    return (want) => ({ is: values.size === 1 ? values.has(want) : null, ids: values.size === 1 ? ids : [], look: [look] });
  };

  const symptoms = pick('symptom');
  const lines = (set: Set<string>): Seen => { const ids = symptoms.filter((item) => set.has(item.code)).map((item) => item.id); return { is: symptoms.length ? ids.length > 0 : null, ids: ids.length ? ids : symptoms.map((item) => item.id), look: ['symptom'] }; };
  const every = (set: Set<string>): Seen => ({ is: symptoms.length ? symptoms.every((item) => set.has(item.code)) : null, ids: symptoms.map((item) => item.id), look: ['symptom'] });
  const job = value('job', pick('job'), (item: { state: string }) => item.state);
  const onDisk = value('checkout', pick('checkout'), (item: { sha: string }) => (item.sha === failed.commit ? 'this' : 'other'));
  const base = value('base-run', pick('same-check', (item) => item.on === 'base'), (item: { result: string }) => item.result);
  const elsewhere = value('unrelated-run', pick('same-check', (item) => item.on === 'unrelated-change'), (item: { result: string }) => item.result);
  const dependencies = value('dependencies', pick('compared', (item) => item.part === 'dependencies'), (item: { result: string }) => item.result);
  const configuration = value('configuration', pick('compared', (item) => item.part === 'configuration'), (item: { result: string }) => item.result);
  const source = value('source', pick('compared', (item) => item.part === 'source'), (item: { result: string }) => item.result);
  const artifact = value('artifact', pick('artifact'), (item: { result: string }) => item.result);
  const ledger = value('ledger', pick('ledger'), (item: { result: string }) => item.result);
  const without = (part: Part): ((want: string) => Seen) => value(`without-${part}`, pick('without', (item) => item.part === part), (item: { result: string }) => item.result);
  const [noChange, noPackages, noSettings, noDeployment] = [without('change'), without('dependencies'), without('configuration'), without('deployment')];
  // Different results on one commit are no contradiction. They are what an unstable check looks like.
  const again = pick('same-check', (item) => item.on === 'this-commit');
  const repeat = (result: string): Seen => { const ids = again.filter((item) => item.result === result).map((item) => item.id); return { is: ids.length ? true : again.length ? false : null, ids: ids.length ? ids : again.map((item) => item.id), look: ['other-attempt'] }; };

  const started = not(job('never-started'));
  const passes = repeat('passed');
  /** A pass before the failure is another matter: something can have changed since. */
  const cured = ((): Seen => { const ids = again.filter((item) => item.result === 'passed' && Date.parse(item.at) >= moment).map((item) => item.id); return { is: ids.length ? true : again.length ? false : null, ids: ids.length ? ids : again.map((item) => item.id), look: ['other-attempt'] }; })();
  /** It does not depend on luck: the tool says the same each time, or another run failed in the same way and none passed. */
  const steady = any(all(every(EXACT), passes.is === true ? not(passes) : { is: true, ids: [], look: [] }), all(repeat('failed-same'), not(passes)));
  /** The check passes with one thing put back, and that is no accident. */
  const proves = (part: Seen): Seen => all(part, cured.is === true ? not(cured) : { is: true, ids: [], look: [] }, any(symptoms.length ? not(lines(FICKLE)) : { is: null, ids: [], look: ['symptom'] }, repeat('failed-same')));
  const [mine, baseGood] = [onDisk('this'), base('passed')];
  const service = lines(RUNNING);
  /** The settings can only matter to something that runs. */
  const settingsSame = any(symptoms.length ? not(service) : { is: null, ids: [], look: ['symptom'] }, configuration('same'));
  const filesFit = any(symptoms.length ? not(lines(MIGRATION)) : { is: null, ids: [], look: ['symptom'] }, ledger('matches'), ledger('behind'));
  const outside = any(lines(OUTSIDE), job('runner-lost'));
  const noise = any(outside, lines(UNCLEAR));
  const event = (what: 'deployment' | 'configuration' | 'incident'): Seen => { const items = pick('event', (item) => item.what === what); return { is: items.some((item) => item.reaches === 'yes') ? true : null, ids: items.map((item) => item.id), look: ['event'] }; };

  /** Nothing was deployed that a running service may depend on, or it was taken back and changed nothing. */
  const quiet = any(symptoms.length ? not(service) : { is: null, ids: [], look: ['symptom'] }, noDeployment('failed-same'), { is: event('deployment').ids.length ? null : true, ids: [], look: ['event', 'without-deployment'] });
  const otherwise = any(noChange('passed'), noPackages('passed'), noSettings('passed'), noDeployment('passed'));
  interface Rule { cause: CausalCause; /** A reason to think of it at all. */ suspect: boolean; holds: Seen; not: Seen[] }
  const rules: Rule[] = [
    { cause: 'stale-checkout', suspect: mine.is !== true && started.is !== false, holds: onDisk('other'), not: [mine, not(started)] },
    { cause: 'inherited-failure', suspect: base('failed-same').is !== false && started.is !== false, holds: all(started, mine, base('failed-same'), symptoms.length ? not(noise) : { is: null, ids: [], look: ['symptom'] }), not: [baseGood, base('failed-other'), not(started)] },
    { cause: 'infrastructure', suspect: job('never-started').is === true || noise.is !== false || (job('ran').is === null && !symptoms.length) || elsewhere('failed-same').is === true,
      holds: any(job('never-started'), all(outside, any(all(passes, not(repeat('failed-same'))), elsewhere('failed-same'), event('incident'))), all(any(lines(new Set(['install-error'])), noise), elsewhere('failed-same')), all(job('runner-lost'), every(new Set([...OUTSIDE, ...UNCLEAR])), any(not(repeat('failed-same')), { is: again.length ? null : true, ids: [], look: ['other-attempt'] }))), not: [all(job('ran'), every(EXACT)), all(repeat('failed-same'), elsewhere('passed')), all(repeat('failed-same'), noChange('passed'))] },
    { cause: 'unstable-check', suspect: passes.is !== false && every(EXACT).is !== true && lines(RELEASE).is !== true && lines(MIGRATION).is !== true && started.is !== false,
      holds: all(started, mine, cured, symptoms.length ? not(outside) : { is: null, ids: [], look: ['symptom'] }, any(symptoms.length ? not(noise) : { is: null, ids: [], look: ['symptom'] }, elsewhere('passed')), settingsSame), not: [not(started), not(mine), elsewhere('failed-same'), all(repeat('failed-same'), not(passes))] },
    { cause: 'dependency-incompatibility', suspect: dependencies('changed').is === true || (dependencies('same').is === null && (!symptoms.length || lines(PACKAGES).is === true)) || noPackages('passed').is === true,
      holds: all(started, mine, any(proves(noPackages('passed')), all(dependencies('changed'), steady, source('same'), settingsSame, quiet))), not: [dependencies('same'), noPackages('failed-same'), base('failed-same'), not(started), not(mine), cured] },
    { cause: 'migration-drift', suspect: lines(MIGRATION).is === true || ledger('has-other').is === true, holds: all(started, mine, lines(MIGRATION), ledger('has-other')), not: [ledger('matches'), ledger('behind'), not(started), not(mine)] },
    { cause: 'configuration-regression', suspect: configuration('changed').is === true || event('configuration').is === true || (service.is === true && configuration('same').is === null) || noSettings('passed').is === true,
      holds: all(started, mine, any(proves(noSettings('passed')), all(configuration('changed'), steady, source('same'), dependencies('same'), quiet))), not: [configuration('same'), noSettings('failed-same'), base('failed-same'), not(started), not(mine), cured] },
    { cause: 'release-step', suspect: lines(RELEASE).is === true, holds: all(lines(RELEASE), artifact('built')), not: [artifact('not-built'), not(started), not(mine), otherwise] },
    { cause: 'other-deployment', suspect: event('deployment').ids.length > 0, holds: all(started, mine, event('deployment'), proves(noDeployment('passed'))), not: [noDeployment('failed-same'), not(started), not(mine), cured] },
    { cause: 'source-defect', suspect: lines(OUTSIDE).is !== true || symptoms.length > 1 || noChange('passed').is === true,
      holds: all(started, mine, any(proves(noChange('passed')), all(baseGood, steady, symptoms.length ? not(outside) : { is: null, ids: [], look: ['symptom'] }, symptoms.length ? not(lines(RELEASE)) : { is: null, ids: [], look: ['symptom'] }, filesFit, source('changed'), any(dependencies('same'), noPackages('failed-same')), any(settingsSame, noSettings('failed-same')), quiet))),
      not: [not(started), not(mine), base('failed-same'), noChange('failed-same'), source('same'), passes] },
  ];

  const alternatives: Alternative[] = [];
  for (const rule of rules) {
    if (!rule.suspect && rule.holds.is !== true) continue;
    const against = rule.not.filter((one) => one.is === true);
    const status = against.length ? 'ruled-out' : rule.holds.is === true ? 'supported' : 'possible';
    alternatives.push({ cause: rule.cause, status, claim: CLAIM[rule.cause], for: [...new Set(rule.holds.is === false ? [] : rule.holds.ids)].sort(), against: [...new Set(against.flatMap((one) => one.ids))].sort(), missing: status === 'possible' ? ORDER.filter((look) => [rule.holds, ...rule.not].some((one) => one.is === null && one.look.includes(look))) : [] });
  }
  // Two causes that both seem shown cannot both be the one that is told.
  const shown = alternatives.filter((one) => one.status === 'supported');
  if (shown.length > 1) for (const one of shown) one.status = 'possible';
  const rank = { supported: 0, possible: 1, 'ruled-out': 2 };
  alternatives.sort((a, b) => rank[a.status] - rank[b.status] || a.missing.length - b.missing.length || (a.cause < b.cause ? -1 : 1));
  const cause = alternatives[0]?.status === 'supported' ? alternatives[0].cause : null;
  const live = alternatives.filter((one) => one.status === 'possible');
  let next: CausalAnswer['next'] = null;
  if (!cause) for (const look of ORDER) { const parts = live.filter((one) => one.missing.includes(look)).map((one) => one.cause); if (parts.length > (next?.parts.length ?? 0)) next = { read: look, what: WHAT[look], parts }; }
  const out: Omit<CausalAnswer, 'digest'> = {
    schemaVersion: CAUSAL_SCHEMA, version: CAUSAL_VERSION, failed, asOf, verdict: cause ? 'supported' : 'open', cause, alternatives, next,
    coincidences, conflicts: conflicts.filter((one, i) => conflicts.findIndex((other) => other.about === one.about) === i).sort((a, b) => (a.about < b.about ? -1 : 1)), notUsed,
  };
  return { ...out, digest: digestOf(out) };
}

/** Why a record cannot speak about this failure. The exact commit, the exact attempt and the time decide. */
function reject(item: Observation, failed: FailedRun, end: number): string | null {
  const at = Date.parse(item.at);
  if (!Number.isFinite(at)) return 'it has no time';
  if (at > end) return 'it is from after the time of the question';
  const same = item.run?.id === failed.runId && item.run.attempt === failed.attempt;
  switch (item.kind) {
    case 'symptom': case 'job': case 'checkout': return item.commit !== failed.commit ? 'it is of another commit' : !same ? 'it is of another run or attempt' : null;
    case 'compared': case 'artifact': case 'ledger': return item.commit !== failed.commit ? 'it is of another commit' : null;
    case 'same-check':
      if (item.run === null) return 'it names no run';
      if (same) return 'it is the failed attempt itself';
      if (item.result === 'unfinished') return 'the run has not finished';
      if (item.on === 'base') return failed.base === null || item.commit !== failed.base ? 'it is not of the base commit' : null;
      if (item.on === 'this-commit') return item.commit !== failed.commit ? 'it is of another commit' : null;
      return item.commit === failed.commit ? 'it is of this commit, and not of an unrelated change' : null;
    case 'without':
      if (item.run === null) return 'it names no run';
      if (same) return 'it is the failed attempt itself';
      return at <= Date.parse(failed.failedAt) ? 'it did not finish after the failure' : null;
    case 'event': return null;
  }
}

/** What the stored records of one failed attempt already say. What they do not say is left out, and never guessed. */
export function observationsOf(input: DiagnosisInput, failed: FailedRun): Observation[] {
  const out: Observation[] = [];
  const add = (id: string, at: string, commit: CommitSha | null, run: Observation['run'], fact: Fact): void => { out.push({ id, at, commit, run, ...fact }); };
  const run = { id: failed.runId, attempt: failed.attempt };
  const broken = input.jobs.filter((job) => job.headSha === failed.commit && job.runId === failed.runId && job.attempt === failed.attempt && (job.conclusion === 'failure' || job.conclusion === 'timed_out'));
  for (const job of broken) {
    if (job.runnerAssigned && job.startedAt !== null) add(`job:${job.jobId}`, job.completedAt ?? failed.failedAt, failed.commit, run, { kind: 'job', state: 'ran' });
    // A job that somebody cancelled in the queue is not in this list. Nobody knows whether a runner would have come.
    else if (!job.runnerAssigned && job.startedAt === null) add(`job:${job.jobId}`, job.completedAt ?? failed.failedAt, failed.commit, run, { kind: 'job', state: 'never-started' });
  }
  for (const [i, one] of input.signatures.entries()) if (broken.some((job) => job.jobId === one.jobId)) add(`signature:${one.jobId}/${i}`, failed.failedAt, failed.commit, run, { kind: 'symptom', code: one.code, subject: one.subject });
  const workflow = input.runs.find((one) => one.runId === failed.runId)?.workflowPath;
  if (workflow === undefined) return out;
  const other = (one: DiagnosisInput['runs'][number], on: 'base' | 'this-commit', result: Extract<Fact, { kind: 'same-check' }>['result']): void => add(`run:${one.runId}/${one.attempt}`, one.updatedAt, one.headSha, { id: one.runId, attempt: one.attempt }, { kind: 'same-check', on, result });
  // How another attempt of this commit failed is not in the input, so only one that passed says something.
  for (const one of input.runs) if (one.headSha === failed.commit && one.workflowPath === workflow && !(one.runId === failed.runId && one.attempt === failed.attempt) && (one.conclusion === 'success' || one.conclusion === null)) other(one, 'this-commit', one.conclusion === null ? 'unfinished' : 'passed');
  const mine = new Set(input.signatures.map((one) => `${one.code} ${one.subject}`));
  if (input.baseline?.coverage.complete) for (const one of input.baseline.runs) if (one.workflowPath === workflow && (one.conclusion === null || ['success', 'failure', 'timed_out'].includes(one.conclusion))) other(one, 'base', one.conclusion === null ? 'unfinished' : one.conclusion === 'success' ? 'passed' : input.baseline.signatures.some((line) => mine.has(`${line.code} ${line.subject}`)) ? 'failed-same' : 'failed-other');
  return out;
}
