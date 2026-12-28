import { spawnSync } from 'node:child_process';
import { AxalError } from '#shared';

export type Ran = { status: number; out: string; err: string };
const IDENTITY = ['-c', 'user.name=Integration rehearsal', '-c', 'user.email=rehearsal@invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'rerere.enabled=false', '-c', 'merge.conflictStyle=merge', '-c', 'gc.auto=0'];

/** Git in one folder. It never fetches, pushes or runs a hook, and settings of the caller's environment do not reach it. */
export class Git {
  readonly root: string;
  constructor(root: string) { this.root = root; }
  run(args: readonly string[], env: Record<string, string> = {}, input?: string): Ran {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    const r = spawnSync('git', [...IDENTITY, ...args], { cwd: this.root, env: { ...clean, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C', ...env } as NodeJS.ProcessEnv, encoding: 'utf8', maxBuffer: 256 << 20, ...(input === undefined ? {} : { input }) });
    return { status: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
  }
  text(...args: string[]): string {
    const r = this.run(args);
    if (r.status !== 0) throw new AxalError('GIT_FAILED', `git ${args[0]} did not work`);
    return r.out.trim();
  }
  lines(...args: string[]): string[] { return this.text(...args).split('\n').filter(Boolean); }
  /** The full id of a commit that is here, or null. */
  commit(rev: string): string | null { const r = this.run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`]); return r.status === 0 ? r.out.trim() : null; }
  tree(rev: string): string { return this.text('rev-parse', '--verify', `${rev}^{tree}`); }
  contains(descendant: string, ancestor: string): boolean { return this.run(['merge-base', '--is-ancestor', ancestor, descendant]).status === 0; }
  mergeBase(a: string, b: string): string | null { const r = this.run(['merge-base', a, b]); return r.status === 0 ? r.out.trim() : null; }
  /** One id for each change of a commit that is no merge, the same wherever it was copied to. */
  patchIds(head: string, not: readonly string[]): string[] {
    const log = this.run(['log', '-p', '--no-merges', '--no-ext-diff', '--no-textconv', '--format=commit %H', head, '--not', ...not]), ids = this.run(['patch-id', '--stable'], {}, log.out);
    if (log.status !== 0 || ids.status !== 0) throw new AxalError('GIT_FAILED', 'the changes could not be compared');
    return ids.out.split('\n').filter(Boolean).map((l) => l.split(' ')[0]!);
  }
  isClean(): boolean { return this.text('status', '--porcelain', '--untracked-files=normal') === ''; }
}
