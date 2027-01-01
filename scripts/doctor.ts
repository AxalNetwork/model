/**
 * Says what works on this machine, what each command does and what an error code means. It only reads, and it needs no
 * installed package, so it also helps when the installation is what is broken.
 *
 *   npm run doctor                          checks this machine
 *   npm run doctor -- capabilities          what works now, what needs something, and what is off on purpose
 *   npm run doctor -- commands [word]       every command of this repository, from its own source
 *   npm run doctor -- explain <CODE>        what to do about an error code
 */
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODE_ENGINE, NODE_MINIMUMS, NPM_MINIMUM, supportedNode, supportedNpm, versionParts } from './runtime-policy.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PAGE = 'docs/operations/capabilities.md';
const read = (path: string, root = ROOT): string => readFileSync(join(root, path), 'utf8');

export type Check = { name: string; state: 'ok' | 'failed' | 'warning' | 'not_tested'; code?: 'LOCK_UNREADABLE' | 'WORKSPACE_MISSING' | 'NODE_UNSUPPORTED' | 'NPM_UNSUPPORTED'; detail: string; next: string | null };
export type Capability = { id: string; title: string; state: 'works' | 'needs' | 'off'; proof: string; limit: string; try?: string; needs?: string; who?: string };
type Machine = { root: string; node: string; platform: string; arch: string; uid: number | null; has(program: string): string | null };

export const thisMachine: Machine = {
  root: ROOT, node: process.versions.node, platform: process.platform, arch: process.arch, uid: process.getuid?.() ?? null,
  has: (program) => { const r = spawnSync(program, ['--version'], { encoding: 'utf8', timeout: 10_000 }); return r.status === 0 ? (r.stdout || r.stderr).trim().split('\n')[0]! : null; },
};
const WORKSPACE = '@axalnetwork/engineering-contracts';
type Locked = { name?: string; version?: string; link?: boolean; resolved?: string; optional?: boolean; dependencies?: Record<string, string>; workspaces?: string[] };
const packageAt = (root: string, path: string): { version?: string; name?: string; exports?: Record<string, unknown> } => JSON.parse(read(join(path, 'package.json'), root));

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function workspaceReady(root: string, locked: Record<string, Locked>): boolean {
  try {
    const location = `node_modules/${WORKSPACE}`, link = locked[location], target = link?.resolved;
    if (link?.link !== true || !target || !locked['']?.workspaces?.includes(target)) return false;
    const canonical = realpathSync(join(root, target));
    if (!inside(realpathSync(root), canonical) || realpathSync(join(root, location)) !== canonical) return false;
    const installed = packageAt(root, target), declared = locked[target];
    if (declared?.name !== WORKSPACE || installed.name !== WORKSPACE || !installed.version || installed.version !== declared.version ||
        installed.version !== locked['']?.dependencies?.[WORKSPACE]) return false;
    const entry = installed.exports?.['.'];
    if (typeof entry !== 'string' || !entry.startsWith('./')) return false;
    const actual = realpathSync(resolve(canonical, entry));
    if (!inside(canonical, actual) || !statSync(actual).isFile()) return false;
    accessSync(actual, constants.R_OK);
    return realpathSync(createRequire(resolve(root, 'package.json')).resolve(WORKSPACE)) === actual;
  } catch { return false; }
}

function packages(root: string): Check {
  const next = 'Run npm ci to restore installed packages and workspace links';
  try {
    const { packages: locked } = JSON.parse(read('package-lock.json', root)) as { packages: Record<string, Locked> };
    if (!locked?.['']) throw Error();
    const wrong = Object.entries(locked).filter(([path, p]) => path.startsWith('node_modules/') && !p.link && !p.optional).filter(([path, p]) => {
      try { return packageAt(root, path).version !== p.version; } catch { return true; }
    }).length;
    if (!workspaceReady(root, locked)) return { name: 'packages', state: 'failed', code: 'WORKSPACE_MISSING', detail: 'the required contracts workspace is missing or does not match the lockfile and its export', next };
    if (wrong) return { name: 'packages', state: 'failed', detail: `${wrong} installed package${wrong === 1 ? ' is' : 's are'} missing or of another version`, next };
    return { name: 'packages', state: 'ok', detail: 'as in package-lock.json', next: null };
  } catch { return { name: 'packages', state: 'failed', code: 'LOCK_UNREADABLE', detail: 'package-lock.json is missing or unreadable', next: 'Restore package-lock.json from the checkout, then run npm ci' }; }
}

/** Looks at the machine. Only `--version` probes run, and nothing is written. */
export function diagnose(m: Machine): Check[] {
  const ok = (name: string, detail: string): Check => ({ name, state: 'ok', detail, next: null });
  const checks: Check[] = [];
  checks.push(supportedNode(m.node) ? ok('node', m.node) : {
    name: 'node', state: 'failed', code: 'NODE_UNSUPPORTED', detail: `Node.js ${versionParts(m.node) ? m.node : 'version unknown'} must satisfy ${NODE_ENGINE}`,
    next: `Install Node.js ${NODE_MINIMUMS[0]}, the version in .node-version`,
  });
  const npm = m.has('npm');
  checks.push(supportedNpm(npm) ? ok('npm', npm!) : { name: 'npm', state: 'failed', code: 'NPM_UNSUPPORTED', detail: `npm ${NPM_MINIMUM} or newer is required`, next: 'Install a supported npm version before running npm ci' });
  checks.push(packages(m.root));

  const git = m.has('git');
  checks.push(git ? ok('git', git) : { name: 'git', state: 'failed', detail: 'Git was not found', next: 'Install Git. The mirror, the graph and npm run ask need it' });
  const python = m.has('python3');
  checks.push(python ? ok('python', python) : { name: 'python', state: 'warning', detail: 'Python 3 was not found', next: 'Install it only for the sandbox, local models and the Cloudflare example. Their tests are skipped without it' });

  const probe = 'sudo env "PATH=$PATH" AXAL_REQUIRE_SANDBOX=1 node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test "src/sandbox/**/*.test.ts"';
  checks.push(m.platform !== 'linux' || m.arch !== 'x64'
    ? { name: 'isolation', state: 'warning', detail: `the sandbox is tested on Linux x64 only, and this is ${m.platform} ${m.arch}`, next: 'Do not run a job here. Everything else works' }
    : { name: 'isolation', state: 'not_tested', detail: m.uid === 0 ? 'this looks possible here, and only the probe can show it' : 'it needs root, and you are not root', next: `Before the first job, run: ${probe}` });

  // Only its presence. `ops status` opens it, read only, and knows what to look for.
  checks.push(existsSync(join(m.root, '.axal', 'state.sqlite'))
    ? { name: 'state', state: 'not_tested', detail: 'there is local state in .axal', next: 'Run npm run ops -- status' }
    : { name: 'state', state: 'warning', detail: 'there is no local state in .axal', next: 'Run npm run ops -- init, or give --dir if it is elsewhere' });
  return checks;
}

export const capabilities = (root = ROOT): Capability[] => (JSON.parse(read('docs/operations/capabilities.json', root)) as { capabilities: Capability[] }).capabilities;
const GROUPS = [['works', 'Works now, offline', 'Try it'], ['needs', 'Needs something first', 'Needs'], ['off', 'Off on purpose', 'Who can change that']] as const;
const last = (c: Capability): string => c.try ?? c.needs ?? c.who ?? '';
export function capabilityPage(root = ROOT): string {
  const { asOf } = JSON.parse(read('docs/operations/capabilities.json', root)) as { asOf: string };
  return [
    '# What works, what needs something, and what is off', '',
    'Generated from [capabilities.json](capabilities.json) by `npm run doctor -- capabilities --write`. Do not edit it by hand.', '',
    `As of ${asOf}. "Works" means that its tests pass on synthetic data. It does not mean that somebody independent has accepted it:`, 'nobody has yet. This page grants nothing.',
    ...GROUPS.flatMap(([state, title, head]) => ['', `## ${title}`, '', `| Capability | ${head} | Limit | See |`, '| --- | --- | --- | --- |',
      ...capabilities(root).filter((c) => c.state === state).map((c) => `| ${c.title} | ${c.try ? `\`${c.try}\`` : last(c)} | ${c.limit} | [${c.proof.split('/').at(-1)}](${relative('docs/operations', c.proof)}) |`)]),
    '',
  ].join('\n');
}

export type Command = { file: string; line: string };
/** Read from the comments at the top of each file, so a command that nobody listed is still found. */
export function commands(root = ROOT): Command[] {
  const found: Command[] = [];
  const visit = (dir: string): void => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.isDirectory()) { if (!['node_modules', 'fixtures'].includes(e.name)) visit(path); continue; }
      if (!/\.(?:ts|mjs)$/.test(e.name) || /\.test\.ts$/.test(e.name)) continue;
      for (const l of read(path, root).split('\n').slice(0, 45)) {
        const line = /^ \*\s+((?:npm run [a-z-]+|(?:echo .+ \| )npm run [a-z-]+|node (?:--\S+ )*(\S+\.(?:ts|mjs)))\b.*)$/.exec(l);
        if (line && (line[2] === undefined || line[2] === path)) found.push({ file: path, line: line[1]!.replace(/\s{2,}/g, '   ').trim() });
      }
    }
  };
  for (const dir of ['scripts', 'src', 'eval', 'bench', 'drills', 'packages']) visit(dir);
  const scripts = Object.keys((JSON.parse(read('package.json', root)) as { scripts: Record<string, string> }).scripts).filter((s) => !found.some((c) => new RegExp(`npm run ${s}(?![\\w-])`).test(c.line)));
  return [...scripts.map((s) => ({ file: 'package.json', line: `npm run ${s}` })), ...found];
}

const GUIDES = 'docs/operations';
/** Every guide in the folder, so a new one is found without a change here. */
const tables = (root: string): string[] => readdirSync(join(root, GUIDES)).filter((f) => f.endsWith('.md')).sort().map((f) => `${GUIDES}/${f}`);
/** The guides hold the advice. This finds the row, so there is only one text to keep right. */
export function explain(code: string, root = ROOT): { file: string; advice: string }[] {
  return tables(root).flatMap((file) => read(file, root).split('\n').flatMap((l) => {
    const cells = l.split(/(?<!\\)\|/).map((c) => c.trim());
    return cells.length >= 4 && cells[1]!.split(/[,\s]+/).includes(`\`${code}\``) ? [{ file, advice: cells.slice(2, -1).join('. ').replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)') }] : [];
  }));
}

function main(args: string[]): number {
  const [command, word, ...more] = args;
  const say = (text: string): void => { console.log(text); };
  if (command === undefined) {
    const checks = diagnose(thisMachine);
    for (const c of checks) say(`${{ ok: 'ok      ', failed: 'FAILED  ', warning: 'warning ', not_tested: 'not run ' }[c.state]} ${c.name.padEnd(10)} ${c.detail}${c.next ? `\n${' '.repeat(20)}${c.next}` : ''}`);
    const failed = checks.some((c) => c.state === 'failed');
    say(failed ? '\nRepair what failed first, then run this again.' : '\nNext: npm run check tests everything here. npm run doctor -- capabilities says what you can do.');
    return failed ? 1 : 0;
  }
  if (command === 'capabilities' && !more.length && (word === undefined || word === '--write')) {
    if (word) { writeFileSync(join(ROOT, PAGE), capabilityPage()); return 0; }
    for (const [state, title] of GROUPS) { say(`${title}:`); for (const c of capabilities().filter((x) => x.state === state)) say(`  ${c.title}\n      ${{ works: 'try: ', needs: 'needs: ', off: 'only by: ' }[state]}${last(c)}\n      limit: ${c.limit}`); say(''); }
    say('Nobody independent has accepted any of this yet.');
    return 0;
  }
  if (command === 'commands' && !more.length) {
    const hits = commands().filter((c) => !word || `${c.file} ${c.line}`.toLowerCase().includes(word.toLowerCase()));
    for (const c of hits) say(c.line);
    if (!hits.length) say('No command matches this word.');
    return hits.length ? 0 : 1;
  }
  if (command === 'explain' && word && !more.length) {
    const found = explain(word.toUpperCase());
    for (const f of found) say(`${word.toUpperCase()}: ${f.advice}\n  from ${f.file}`);
    if (!found.length) say(`${word.toUpperCase().slice(0, 80)} is in no guide. Search the source for it, and report on issue #25 that it is missing.`);
    return found.length ? 0 : 1;
  }
  console.error('Usage: npm run doctor [-- capabilities | commands [word] | explain <CODE>]');
  return 2;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
