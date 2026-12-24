/**
 * A git client that can only read. It runs a closed list of subcommands on a
 * bare repository, with hooks, submodules, LFS, user configuration and every
 * transport but the approved one switched off. Nothing is ever checked out.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';
import type { BlobId, ChangedPath, CommitSha, HistoryRelation } from './contract.ts';
import { compare, gitBlobId, isFullSha } from './canonical.ts';

const SUBCOMMANDS = new Set(['init', 'fetch', 'ls-remote', 'rev-parse', 'cat-file', 'ls-tree', 'diff-tree', 'merge-base', 'rev-list', 'version']);
const BRANCH = /^(?!.*(?:\.\.|@\{|\/\/|\.lock(?:\/|$)))[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const NULL_ID = '0'.repeat(40);

export class GitError extends Error {
  readonly code: string;
  constructor(code: string, detail = '') { super(detail ? `${code}: ${detail}` : code); this.name = 'GitError'; this.code = code; }
}

export interface TreeEntry { mode: string; type: string; id: string; size: number; path: string }

export interface GitOptions {
  /** Bare repository directory. Created on first use. */
  gitDir: string;
  /** Local paths are refused unless a test opts in. */
  allowFileTransport?: boolean;
  timeoutMs?: number;
}

export class ReadOnlyGit {
  readonly gitDir: string;
  private readonly env: Record<string, string>;
  private readonly config: string[];
  private readonly timeoutMs: number;

  constructor(options: GitOptions) {
    this.gitDir = options.gitDir;
    this.timeoutMs = options.timeoutMs ?? 600_000;
    const env: Record<string, string> = {
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '',
      GIT_LFS_SKIP_SMUDGE: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', HOME: '/nonexistent',
    };
    // Network plumbing only. Tokens, askpass helpers and inline git configuration stay outside.
    for (const name of ['PATH', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'GIT_SSL_CAINFO', 'SSL_CERT_FILE']) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    this.env = env;
    this.config = [
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.symlinks=false',
      '-c', 'credential.helper=', '-c', 'http.proxyAuthMethod=basic', '-c', 'http.followRedirects=false',
      '-c', 'submodule.recurse=false', '-c', 'fetch.recurseSubmodules=false', '-c', 'fetch.fsckObjects=false',
      '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=',
      '-c', 'filter.lfs.required=false', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
      ...(options.allowFileTransport ? ['-c', 'protocol.file.allow=always'] : []),
    ];
  }

  private args(args: string[]): string[] {
    const subcommand = args[0] ?? '';
    if (!SUBCOMMANDS.has(subcommand)) throw new GitError('git_subcommand_refused', subcommand);
    return [...this.config, `--git-dir=${this.gitDir}`, ...args];
  }

  /** Exit status and stdout. `accept` lists the non-zero codes that carry an answer. */
  private run(args: string[], accept: number[] = []): { status: number; stdout: Buffer } {
    const result = spawnSync('git', this.args(args), { env: this.env, timeout: this.timeoutMs, maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] });
    if (result.error) throw new GitError('git_unavailable', result.error.message);
    const status = result.status ?? -1;
    if (status !== 0 && !accept.includes(status)) {
      throw new GitError(`git_${args[0]}_failed`, result.stderr.toString('utf8').trim().split('\n').slice(-2).join(' ').slice(0, 300));
    }
    return { status, stdout: result.stdout };
  }

  init(): void {
    if (existsSync(`${this.gitDir}/HEAD`)) return;
    mkdirSync(this.gitDir, { recursive: true });
    this.run(['init', '--bare', '--quiet', '--template=']);
  }

  /** The default branch and its commit as the remote reports them now. */
  resolveRemote(url: string, branch: string | null): { branch: string; commit: CommitSha } {
    const lines = this.run(['ls-remote', '--symref', '--', url, 'HEAD', ...(branch ? [`refs/heads/${branch}`] : [])]).stdout.toString('utf8').split('\n');
    let name = branch;
    if (!name) {
      const match = lines.map((line) => /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line)).find(Boolean);
      if (!match) throw new GitError('default_branch_unresolved');
      name = match[1]!;
    }
    if (!BRANCH.test(name)) throw new GitError('branch_name_refused', name.slice(0, 80));
    const wanted = branch ? `refs/heads/${branch}` : 'HEAD';
    const commit = lines.map((line) => line.split('\t')).find(([id, ref]) => ref === wanted && isFullSha(id))?.[0];
    if (!isFullSha(commit)) throw new GitError('remote_ref_missing', wanted);
    return { branch: name, commit };
  }

  /**
   * Fetches one branch into a private ref and returns the commit that arrived.
   * It can differ from an earlier `resolveRemote` when the branch moved.
   */
  fetchBranch(url: string, branch: string, depth: number | null): CommitSha {
    if (!BRANCH.test(branch)) throw new GitError('branch_name_refused', branch.slice(0, 80));
    const target = `refs/mirror/${branch}`;
    this.run(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', ...(depth ? [`--depth=${depth}`] : []),
      '--', url, `+refs/heads/${branch}:${target}`]);
    return this.commit(target);
  }

  commit(rev: string): CommitSha {
    const out = this.run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`]).stdout.toString('utf8').trim();
    if (!isFullSha(out)) throw new GitError('commit_unresolved', rev.slice(0, 80));
    return out;
  }

  hasCommit(commit: CommitSha): boolean {
    return isFullSha(commit) && this.run(['cat-file', '-e', `${commit}^{commit}`], [1, 128]).status === 0;
  }

  tree(commit: CommitSha): string {
    return this.run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${commit}^{tree}`]).stdout.toString('utf8').trim();
  }

  /** Every tree entry, symlinks and submodules included, in byte order of the path. */
  listTree(commit: CommitSha): TreeEntry[] {
    const raw = this.run(['ls-tree', '-r', '-z', '--long', '--full-tree', commit]).stdout;
    const entries: TreeEntry[] = [];
    let start = 0;
    while (start < raw.length) {
      const end = raw.indexOf(0, start);
      const tab = raw.indexOf(9, start);
      const [mode = '', type = '', id = '', size = '-'] = raw.toString('latin1', start, tab).split(/ +/);
      const bytes = raw.subarray(tab + 1, end);
      const path = bytes.toString('utf8');
      // A path that is not UTF-8 would be cited wrongly. Keep it distinguishable and unreadable.
      const faithful = Buffer.from(path, 'utf8').equals(bytes) ? path : `\u0000latin1:${bytes.toString('latin1')}`;
      entries.push({ mode, type, id, size: size === '-' ? 0 : Number(size), path: faithful });
      start = end + 1;
    }
    return entries.sort((a, b) => compare(a.path, b.path));
  }

  relation(previous: CommitSha | null, next: CommitSha): HistoryRelation {
    if (previous === null) return 'initial';
    if (previous === next) return 'same';
    if (!this.hasCommit(previous) || !this.hasCommit(next)) return 'unknown';
    if (this.run(['merge-base', '--is-ancestor', previous, next], [1]).status === 0) return 'fast-forward';
    if (this.run(['merge-base', '--is-ancestor', next, previous], [1]).status === 0) return 'rewound';
    // In a shallow clone "no path found" may only mean the history was cut off.
    const shallow = this.run(['rev-parse', '--is-shallow-repository']).stdout.toString('utf8').trim() === 'true';
    const base = this.run(['merge-base', previous, next], [1]);
    return base.status !== 0 && shallow ? 'unknown' : 'diverged';
  }

  changes(from: CommitSha, to: CommitSha): ChangedPath[] {
    const raw = this.run(['diff-tree', '-r', '-z', '-M50%', '-l0', '--no-commit-id', '--full-index', from, to]).stdout.toString('utf8').split('\0');
    const changes: ChangedPath[] = [];
    for (let i = 0; i < raw.length && raw[i];) {
      const [, , oldId = '', newId = '', status = ''] = raw[i]!.split(' ');
      const first = raw[i + 1]!;
      const oldBlob = oldId === NULL_ID ? null : oldId;
      const newBlob = newId === NULL_ID ? null : newId;
      if (status[0] === 'R') {
        changes.push({ kind: 'renamed', path: raw[i + 2]!, from: first, oldBlob, newBlob });
        i += 3;
        continue;
      }
      const kind = status === 'A' ? 'added' : status === 'D' ? 'deleted' : status === 'T' ? 'type-changed' : 'modified';
      changes.push({ kind, path: first, from: null, oldBlob, newBlob });
      i += 2;
    }
    return changes.sort((a, b) => compare(a.path, b.path));
  }

  /**
   * Streams blobs by object id. `onBlob` gets each once, in request order.
   * A missing object or an id that does not match its bytes is an error.
   */
  async readBlobs(ids: BlobId[], onBlob: (id: BlobId, content: Buffer) => void): Promise<void> {
    if (!ids.length) return;
    if (ids.some((id) => !isFullSha(id))) throw new GitError('blob_id_refused');
    const child = spawn('git', this.args(['cat-file', '--batch']), { env: this.env, stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = new Promise<number>((resolve, reject) => { child.on('error', reject); child.on('close', (code) => resolve(code ?? -1)); });
    child.stdin.on('error', () => undefined); // EPIPE surfaces as an incomplete stream below.
    child.stdin.end(`${ids.join('\n')}\n`);
    let index = 0;
    let header: Buffer[] = [];
    let body: Buffer | null = null;
    let filled = 0;
    try {
      for await (const data of child.stdout) {
        const chunk = data as Buffer;
        let at = 0;
        while (at < chunk.length) {
          if (body === null) {
            const newline = chunk.indexOf(10, at);
            if (newline < 0) { header.push(chunk.subarray(at)); break; }
            const line = Buffer.concat([...header, chunk.subarray(at, newline)]).toString('latin1');
            header = [];
            at = newline + 1;
            const [id, type, size] = line.split(' ');
            if (id !== ids[index] || type !== 'blob') throw new GitError('blob_unreadable', line.slice(0, 80));
            body = Buffer.allocUnsafe(Number(size) + 1);
            filled = 0;
          }
          const taken = chunk.copy(body, filled, at);
          filled += taken;
          at += taken;
          if (filled === body.length) {
            const content = body.subarray(0, body.length - 1);
            const id = ids[index]!;
            if (gitBlobId(content) !== id) throw new GitError('blob_hash_mismatch', id);
            onBlob(id, content);
            index += 1;
            body = null;
          }
        }
      }
    } finally {
      child.kill();
    }
    await closed;
    if (index !== ids.length) throw new GitError('blob_stream_incomplete', `${index}/${ids.length}`);
  }
}
