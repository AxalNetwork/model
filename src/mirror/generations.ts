/**
 * Immutable generations on disk, activated by one atomic rename.
 *
 *   <root>/generations/<id>/<artifact files> + generation.json
 *   <root>/CURRENT                             the id readers follow
 *
 * A build writes to `staging-*` and is invisible until every artifact is on
 * disk and digested. A crash at any point leaves CURRENT on the old complete
 * generation. An activated directory is never written again.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { CommitSha, Digest } from './contract.ts';
import { AxalError, canonicalize, digestOf, type Clock } from '#shared';
import { isFullSha } from './canonical.ts';

export const GENERATION_SCHEMA = 'axal.mirror.generation/1' as const;

export interface Generation {
  schemaVersion: typeof GENERATION_SCHEMA;
  id: string;
  repository: string;
  commit: CommitSha;
  /** File name -> digest of its bytes. */
  artifacts: Record<string, Digest>;
  /** Digests of the logical content, comparable across hosts. */
  contentDigests: Record<string, Digest>;
}

export interface Artifact { name: string; commit: CommitSha; contentDigest: Digest }

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function fileDigest(path: string): Digest {
  return `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
}

function writeDurably(path: string, text: string): void {
  const fd = openSync(path, 'wx');
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
}

/** Forces a finished file, or the names in a folder, to disk. */
function sync(path: string): void {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export class GenerationStore {
  readonly root: string;
  private readonly clock: Clock;
  constructor(root: string, clock: Clock) {
    this.root = root;
    this.clock = clock;
    mkdirSync(join(root, 'generations'), { recursive: true });
  }

  /**
   * Runs `build` in a private directory and activates what it returns.
   * One writer at a time; a second one is refused rather than queued.
   */
  async publish(repository: string, commit: CommitSha, build: (dir: string) => Promise<Artifact[]>, hooks: { beforeActivate?: () => void } = {}): Promise<Generation> {
    if (!isFullSha(commit)) throw new AxalError('GENERATION_NEEDS_FULL_SHA', 'generation needs full sha');
    const unlock = this.lock();
    const staging = join(this.root, `staging-${process.pid}-${process.hrtime.bigint()}`);
    try {
      for (const name of readdirSync(this.root)) if (name.startsWith('staging-')) rmSync(join(this.root, name), { recursive: true, force: true });
      mkdirSync(staging);
      const artifacts = await build(staging);
      if (!artifacts.length) throw new AxalError('GENERATION_EMPTY', 'generation empty');
      for (const artifact of artifacts) {
        if (!NAME.test(artifact.name) || artifact.name === 'generation.json') throw new AxalError('GENERATION_ARTIFACT_NAME', 'generation artifact name');
        // A manifest of one commit with a graph of another would cite lines that do not exist.
        if (artifact.commit !== commit) throw new AxalError('GENERATION_INCONSISTENT_REVISION', `generation inconsistent revision: ${artifact.name}`);
      }
      for (const artifact of artifacts) sync(join(staging, artifact.name));
      const contentDigests = Object.fromEntries(artifacts.map((artifact) => [artifact.name, artifact.contentDigest]));
      const id = `${commit.slice(0, 12)}-${digestOf({ repository, commit, contentDigests }).slice(7, 23)}`;
      const target = join(this.root, 'generations', id);
      if (existsSync(target)) {
        const existing = this.read(id);
        this.activate(id, hooks);
        return existing;
      }
      const generation: Generation = {
        schemaVersion: GENERATION_SCHEMA, id, repository, commit, contentDigests,
        artifacts: Object.fromEntries(artifacts.map(({ name }) => [name, fileDigest(join(staging, name))])),
      };
      writeDurably(join(staging, 'generation.json'), canonicalize(generation));
      sync(staging);
      renameSync(staging, target);
      sync(join(this.root, 'generations'));
      this.activate(id, hooks);
      return generation;
    } finally {
      rmSync(staging, { recursive: true, force: true });
      unlock();
    }
  }

  private activate(id: string, hooks: { beforeActivate?: () => void }): void {
    const next = join(this.root, `CURRENT.${process.pid}`);
    rmSync(next, { force: true });
    writeDurably(next, `${id}\n`);
    hooks.beforeActivate?.();
    renameSync(next, join(this.root, 'CURRENT'));
    sync(this.root);
  }

  /** The active generation, or null before the first one. Verifies file digests. */
  current(): Generation | null {
    let id: string;
    try { id = readFileSync(join(this.root, 'CURRENT'), 'utf8').trim(); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    return this.read(id);
  }

  read(id: string): Generation {
    if (!NAME.test(id)) throw new AxalError('GENERATION_ID_REFUSED', 'generation id refused');
    const generation = JSON.parse(readFileSync(join(this.root, 'generations', id, 'generation.json'), 'utf8')) as Generation;
    if (generation.schemaVersion !== GENERATION_SCHEMA || generation.id !== id) throw new AxalError('GENERATION_METADATA_INVALID', 'generation metadata invalid');
    for (const [name, digest] of Object.entries(generation.artifacts)) {
      if (!NAME.test(name) || fileDigest(this.path(id, name)) !== digest) throw new AxalError('GENERATION_ARTIFACT_ALTERED', `generation artifact altered: ${name}`);
    }
    return generation;
  }

  path(id: string, artifact: string): string { return join(this.root, 'generations', id, artifact); }
  list(): string[] { return readdirSync(join(this.root, 'generations')).sort(); }

  /** Deletes generations outside `keep`. The active one always stays. */
  prune(keep: string[]): string[] {
    const active = this.current()?.id;
    const removed = this.list().filter((id) => id !== active && !keep.includes(id));
    for (const id of removed) rmSync(join(this.root, 'generations', id), { recursive: true });
    return removed;
  }

  private lock(): () => void {
    const path = join(this.root, 'LOCK');
    try { writeFileSync(path, String(process.pid), { flag: 'wx' }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = Number(readFileSync(path, 'utf8'));
      // An empty file can be a writer that has just created it: give it the benefit of the doubt.
      const abandoned = owner > 0 ? !isAlive(owner) : this.clock.nowMs() - statSync(path).mtimeMs > 60_000;
      if (!abandoned) throw new AxalError('GENERATION_WRITER_BUSY', 'generation writer busy');
      rmSync(path, { force: true });
      writeFileSync(path, String(process.pid), { flag: 'wx' });
    }
    return () => rmSync(path, { force: true });
  }
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
