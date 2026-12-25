import { execFileSync } from 'node:child_process';
import { copyFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { deriveId, digestOf, nowUtc, sha256, type Clock } from '#shared';
import type { PolicyEngine } from '../../security/index.ts';
import { refuse, treeDigestOf, type SnapshotFile } from './contract.ts';
import { checkSnapshot, manifestOf, readTree, snapshotOf, writeInto } from './tree.ts';

export type Toolchain = { digest: string; path: string; files: { path: string; digest: string }[] };
const stamp = (path: string): string => { const s = statSync(path); return [s.size, s.mtimeMs, s.ctimeMs, s.ino, s.mode].join(':'); };

/**
 * The guest's programs: Node.js, the shared libraries it links to, and nothing else. No shell, no
 * package manager, no Git. The folder is named by the digest of its content.
 */
export class ToolchainStore {
  readonly #root: string;
  readonly #stamps = new Map<string, string>();
  constructor(root: string) { this.#root = join(root, 'toolchains'); mkdirSync(this.#root, { recursive: true, mode: 0o755 }); chmodSync(this.#root, 0o755); }

  build(node = process.execPath): Toolchain {
    const libraries = [...execFileSync('ldd', [node], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }).matchAll(/(?:=> )?(\/\S+) \(0x/g)].map((m) => m[1] ?? '');
    const wanted: [string, string][] = [['bin/node', node], ...libraries.map((l): [string, string] => [/^\/lib(?:64)?\/ld-linux/.test(l) ? l.slice(1) : `lib/${basename(l)}`, l])];
    const files = wanted.map(([path, from]) => ({ path, from, digest: sha256(readFileSync(from)) })).sort((a, b) => (a.path < b.path ? -1 : 1));
    const digest = digestOf(files.map((f) => [f.path, f.digest]));
    const target = join(this.#root, digest.slice(7));
    const made: Toolchain = { digest, path: target, files: files.map(({ path, digest: d }) => ({ path, digest: d })) };
    if (!existsSync(target)) {
      const partial = mkdtempSync(join(this.#root, 'partial-'));
      for (const f of files) { mkdirSync(dirname(join(partial, f.path)), { recursive: true, mode: 0o755 }); copyFileSync(f.from, join(partial, f.path)); chmodSync(join(partial, f.path), 0o555); }
      chmodSync(partial, 0o755);
      renameSync(partial, target);
    }
    this.verify(made);
    return made;
  }

  /** Hashes each file the first time, and again whenever its size, times or inode changed. */
  verify(t: Toolchain): void {
    for (const f of t.files) {
      const path = join(t.path, f.path);
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) refuse('TOOLCHAIN_CHANGED', 'a program is missing');
      if (this.#stamps.get(path) === stamp(path)) continue;
      if (sha256(readFileSync(path)) !== f.digest) refuse('TOOLCHAIN_CHANGED', 'a program is not the approved one');
      this.#stamps.set(path, stamp(path));
    }
  }
}

/**
 * Dependencies that a person approved by digest. The sandbox never installs or downloads anything. A
 * separate, authorized job prepares the files, and no install script ever runs.
 */
export class DependencyCache {
  readonly #root: string;
  readonly #engine: PolicyEngine;
  readonly #clock: Clock;
  readonly #admitted = new Map<string, string>();
  constructor(root: string, engine: PolicyEngine, clock: Clock) { this.#root = join(root, 'dependencies'); this.#engine = engine; this.#clock = clock; mkdirSync(this.#root, { recursive: true, mode: 0o755 }); chmodSync(this.#root, 0o755); }

  /** What a person approves: the digest of every file in the set. */
  static subject(files: SnapshotFile[]): { kind: 'Artifact'; id: `art_${string}`; digest: string } { const digest = treeDigestOf(manifestOf(files)); return { kind: 'Artifact', id: deriveId('art', 'dependencies', digest), digest }; }

  admit(files: SnapshotFile[], decisionId: string): string {
    const { digest } = DependencyCache.subject(files);
    checkSnapshot(snapshotOf(files), { storageBytes: 1024 * 1024 * 1024, files: 200_000 });
    this.#approved(files, decisionId);
    const target = join(this.#root, digest.slice(7));
    if (!existsSync(target)) {
      const partial = mkdtempSync(join(this.#root, 'partial-'));
      try { for (const f of files) writeInto(partial, f); chmodSync(partial, 0o755); renameSync(partial, target); } finally { rmSync(partial, { recursive: true, force: true }); }
    }
    this.#admitted.set(digest, decisionId);
    return digest;
  }

  /** Folder of an approved set. The files and the approval are checked at every use. */
  resolve(digest: string): string {
    const decisionId = this.#admitted.get(digest) ?? refuse('DEPENDENCY_MISSING', 'this set was never approved');
    const target = join(this.#root, digest.slice(7));
    if (!existsSync(target)) refuse('DEPENDENCY_MISSING', 'the approved files are gone');
    const files = readTree(target);
    if (treeDigestOf(manifestOf(files)) !== digest) refuse('DEPENDENCY_CHANGED', 'the files are not the approved ones');
    this.#approved(files, decisionId);
    return target;
  }

  #approved(files: SnapshotFile[], decisionId: string): void {
    const subject = DependencyCache.subject(files);
    const found = this.#engine.usableDecision(decisionId);
    if (!found.ok) return refuse('DEPENDENCY_REVOKED', 'the approval is missing or was withdrawn');
    const d = found.decision;
    if (d.outcome !== 'approved' || d.subject.id !== subject.id || d.subject.digest !== subject.digest || !d.actions.includes('dependency.admit') || d.policyVersion !== this.#engine.policy.version || d.expiresAt === null || nowUtc(this.#clock) >= d.expiresAt || !this.#engine.mayDecide(d.actor.id, 'dependency.admit')) refuse('DEPENDENCY_REVOKED', 'the approval does not cover these files now');
  }
}
