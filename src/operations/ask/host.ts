/** What the host decides before any question: which snapshot, which reader, and whether the service is on. */
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { AxalError, compileSchema, describe, nowUtc, type Clock } from '#shared';
import { Graph } from '../../graph/index.ts';
import { evaluateRights, privateFile, readPrivate, verifyLedger, writePrivate, type LedgerEntry, type RightsDecision } from '../../intake/index.ts';
import { GenerationStore, ReadOnlyGit, verifyManifest, type Manifest } from '../../mirror/index.ts';
import { EvidenceStore, type Filter, type Reader } from '../../retrieval/index.ts';
import type { ReasonCode } from './result.ts';

/** Paths are relative to the folder of this file. The file and everything it names stay outside Git. */
export type AskConfig = {
  configVersion: '1.0.0'; enabled: boolean; project: string; repository: string; commit: string;
  graph: string; source: string; index: string; access: string; operations: string | null; observationMaxAgeMs: number;
};
type Access = { reader: Reader; decisions: RightsDecision[]; revocations: LedgerEntry[]; repositoryKey: string };

const text = { type: 'string', minLength: 1, maxLength: 1000 }, words = { type: 'array', minItems: 1, items: text };
const configIssues = compileSchema({
  type: 'object', additionalProperties: false,
  required: ['configVersion', 'enabled', 'project', 'repository', 'commit', 'graph', 'source', 'index', 'access', 'operations', 'observationMaxAgeMs'],
  properties: {
    configVersion: { const: '1.0.0' }, enabled: { type: 'boolean' }, project: text, repository: { type: 'string', pattern: '^[\\w.-]+/[\\w.-]+$' }, commit: { type: 'string', pattern: '^[0-9a-f]{40}$' },
    graph: text, source: text, index: text, access: text, operations: { anyOf: [text, { type: 'null' }] }, observationMaxAgeMs: { type: 'integer', minimum: 1, maximum: 7 * 86_400_000 },
  },
});
/** The shape that src/retrieval/cli.ts reads, so one access file serves both. */
const accessIssues = compileSchema({
  type: 'object', required: ['reader', 'decisions', 'revocations', 'repositoryKey'],
  properties: {
    reader: { type: 'object', additionalProperties: false, required: ['principal', 'purpose', 'scopes', 'lanes'], properties: { principal: text, purpose: text, scopes: words, lanes: words, paths: words } },
    decisions: { type: 'array' }, revocations: { type: 'array' }, repositoryKey: text,
  },
});

/** Ends the question with a reason that names no path and no private text. */
export class Abstain extends Error {
  readonly reason: ReasonCode;
  constructor(reason: ReasonCode) { super(reason); this.reason = reason; }
}

function parseConfig(path: string): AskConfig {
  let value: unknown;
  try { value = JSON.parse(readPrivate(path).toString('utf8')); } catch { throw new AxalError('CONFIG_INVALID', 'the configuration is missing, is not JSON, or lies inside a Git folder'); }
  const issues = configIssues(value);
  if (issues.length) throw new AxalError('CONFIG_INVALID', describe(issues));
  return value as AskConfig;
}

export function readConfig(path: string): AskConfig {
  const c = parseConfig(path), at = (p: string): string => resolve(dirname(path), p);
  return { ...c, graph: at(c.graph), source: at(c.source), index: at(c.index), access: at(c.access), operations: c.operations === null ? null : at(c.operations) };
}

/** Switch off subsequent questions without resolving or opening any of the configured stores. */
export function suspendAsk(path: string): { state: 'suspended'; changed: boolean } {
  try {
    const file = privateFile(path), config = parseConfig(file);
    if (config.enabled) writePrivate(dirname(file), basename(file), { ...config, enabled: false });
    return { state: 'suspended', changed: config.enabled };
  } catch { throw new AxalError('CONFIG_INVALID', 'the private question configuration could not be suspended'); }
}

/** One opened snapshot. Everything in it is read-only and belongs to the one pinned commit. */
export class Host {
  readonly config: AskConfig;
  readonly clock: Clock;
  readonly graph: Graph;
  readonly manifest: Manifest;
  readonly source: ReadOnlyGit;
  readonly store: EvidenceStore;
  readonly #generation: string;
  readonly #entries: Map<string, Manifest['entries'][number]>;
  #whole: boolean | null = null;

  constructor(config: AskConfig, clock: Clock) {
    this.config = config;
    this.clock = clock;
    this.filter(); // Without rights nothing is opened.
    const folder = (p: string): boolean => lstatSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
    // Looked at first, because opening the store of generations would create a missing folder.
    if (!folder(join(config.graph, 'generations')) || !folder(config.source) || !existsSync(config.index)) throw new Abstain('SNAPSHOT_MISSING');
    const generations = new GenerationStore(config.graph, clock);
    let graph: Graph | null = null;
    try {
      const active = generations.current();
      if (!active?.artifacts['graph.db'] || !active.artifacts['manifest.json']) throw new Abstain('SNAPSHOT_MISSING');
      this.#generation = active.id;
      this.manifest = JSON.parse(readFileSync(generations.path(active.id, 'manifest.json'), 'utf8')) as Manifest;
      verifyManifest(this.manifest);
      graph = new Graph(generations.path(active.id, 'graph.db'), clock);
      const info = graph.info();
      const same = [active, this.manifest, info].every((x) => x.repository === config.repository && x.commit === config.commit);
      if (!same || info.manifestDigest !== this.manifest.digest) throw new Abstain('SNAPSHOT_MISMATCH');
      this.source = new ReadOnlyGit({ gitDir: config.source });
      this.store = new EvidenceStore(privateFile(config.index), { readOnly: true });
      this.graph = graph;
      this.#entries = new Map(this.manifest.entries.map((e) => [e.path, e]));
      if (!this.store.holding('code').some((s) => s.revision === config.commit)) { this.store.close(); throw new Abstain('SNAPSHOT_MISMATCH'); }
    } catch (error) {
      graph?.close();
      throw error instanceof Abstain ? error : new Abstain('SNAPSHOT_MISSING');
    }
  }
  close(): void { this.graph.close(); this.store.close(); }

  /** Reads the rights again at every call, so a withdrawal written meanwhile takes effect at once. */
  filter(): Filter {
    let access: Access;
    try {
      access = JSON.parse(readPrivate(this.config.access).toString('utf8')) as Access;
      if (accessIssues(access).length) throw new Error('shape');
      verifyLedger(access.revocations);
    } catch { throw new Abstain('REVOCATIONS_UNAVAILABLE'); }
    const { reader, decisions, revocations, repositoryKey } = access, { project, commit } = this.config, now = nowUtc(this.clock);
    if (!reader.scopes.includes(project)) throw new Abstain('PROJECT_MISMATCH');
    if (!reader.lanes.includes('code') || !evaluateRights(decisions, revocations, { sourceKey: repositoryKey, revision: commit, use: 'retrieval', purpose: reader.purpose, now }).allowed) throw new Abstain('RIGHTS_DENIED');
    // Only the scope of this project, also if the reader may see more.
    return { reader: { ...reader, scopes: [project] }, now, ledger: revocations, commit, liveMaxAgeMs: this.config.observationMaxAgeMs };
  }

  /** Whether this reader may see this file at this commit now. Not in the index counts as no. */
  visible(path: string, f: Filter): boolean {
    try { return this.#entries.has(path) && this.store.usableRevision(path, f) === this.config.commit; } catch { throw new Abstain('REVOCATIONS_UNAVAILABLE'); }
  }
  /** The file at the pinned commit, as the manifest knows it. */
  entry(path: string): Manifest['entries'][number] | undefined { return this.#entries.get(path); }
  /**
   * Whether the reader sees every readable file. It does not depend on the question, so an answer that is marked as limited
   * says nothing about whether something was hidden this time.
   */
  seesWholeCommit(f: Filter): boolean { return this.#whole ??= this.manifest.entries.every((e) => e.exclusion !== null || this.visible(e.path, f)); }
  /** Another process may have activated a newer graph while the answer was made. */
  unchanged(): boolean { try { return new GenerationStore(this.config.graph, this.clock).current()?.id === this.#generation; } catch { return false; } }
}
