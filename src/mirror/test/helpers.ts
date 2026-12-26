import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { MirrorPolicy, Rule } from '../policy.ts';
import { STUDIOOS_POLICY } from '../policy.ts';
import { ReadOnlyGit } from '../git.ts';

export type Files = Record<string, string | Buffer | { link: string } | null>;

/** A throwaway upstream repository. Commits are deterministic: fixed identity and clock. */
export class Upstream {
  readonly root = mkdtempSync(join(tmpdir(), 'axal-mirror-'));
  readonly dir = join(this.root, 'upstream');
  readonly mirrorDir = join(this.root, 'mirror.git');
  private clock = 1_700_000_000;

  constructor(files: Files = {}) {
    mkdirSync(this.dir);
    this.git('init', '--quiet', '--initial-branch=main');
    if (Object.keys(files).length) this.commit(files);
  }

  git(...args: string[]): string {
    const date = `${this.clock} +0000`;
    return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: this.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '', HOME: this.root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    }).trim();
  }

  /** Writes, links or (null) deletes files, then commits. */
  commit(files: Files): string {
    this.clock += 60;
    for (const [path, content] of Object.entries(files)) {
      const full = join(this.dir, path);
      rmSync(full, { force: true });
      if (content === null) continue;
      mkdirSync(dirname(full), { recursive: true });
      if (typeof content === 'object' && 'link' in content) symlinkSync(content.link, full);
      else { writeFileSync(full, content); chmodSync(full, 0o644); }
    }
    this.git('add', '--all', '--force');
    this.git('commit', '--quiet', '--allow-empty', '-m', 'fixture');
    return this.git('rev-parse', 'HEAD');
  }

  mirror(): ReadOnlyGit { return new ReadOnlyGit({ gitDir: this.mirrorDir, allowFileTransport: true }); }
  policy(rules?: Rule[]): MirrorPolicy { return { ...STUDIOOS_POLICY, url: this.dir, ...(rules ? { rules } : {}) }; }
  remove(): void { rmSync(this.root, { recursive: true, force: true }); }
}

/** The sentences the StudioOS policy looks for, without copying the documents. */
export function studioosEvidence(): Files {
  const files: Record<string, string> = {};
  for (const needle of STUDIOOS_POLICY.rules.flatMap((rule) => rule.evidence)) files[needle.path] = `${files[needle.path] ?? ''}${needle.text}\n`;
  files['wrangler.toml'] += '[env.production.vars]\nAGENT_ENGINE = "off"\nAGENT_AUTONOMY = "manual"\nAGENT_RUNTIME = "do"\n[other]\nMCP_SERVER_ENABLED = "nope"\n';
  return files;
}
