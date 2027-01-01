/**
 * Plans and rehearses the integration of the open pull requests (#213). It never pushes, merges on GitHub, changes a setting or
 * starts a workflow. The guide is docs/integration/STACKS.md.
 *
 *   npm run integration -- snapshot --out <file>                       reads GitHub, and is the only step that needs the network
 *   npm run integration -- plan --snapshot <file>                      writes docs/integration/stack-plan.json
 *   npm run integration -- verify [--snapshot <file>]                  compares the plan with Git, and with a newer snapshot
 *   npm run integration -- rehearse                                    says what would be done
 *   npm run integration -- rehearse --folder <folder> [--batch <id>]   joins the commits in a worktree of its own
 *   npm run integration -- rehearse --folder <folder> --node22 <bin> --node24 <bin>       also runs every step of CI
 *   npm run integration -- report                                      writes docs/integration/STACK.md
 *   npm run integration -- clean --folder <folder>                     removes a rehearsal
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError, systemClock } from '#shared';
import { Git } from './integration/git.ts';
import { gh, takeSnapshot } from './integration/github.ts';
import { readOwners } from './integration/owners.ts';
import { ageMs, buildPlan, gitProblems, liveProblems, readiness, readOrder, readPlan, readSnapshot, structureProblems, type Problem } from './integration/plan.ts';
import { clean, readReceipt, Rehearsal, rehearsedFrom, saveJson, type Receipt } from './integration/rehearse.ts';
import { renderReport } from './integration/report.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url)), DOCS = join(ROOT, 'docs/integration');
const PLACES = { order: join(DOCS, 'stack-order.json'), plan: join(DOCS, 'stack-plan.json'), receipt: join(DOCS, 'stack-receipt.json'), report: join(DOCS, 'STACK.md') };
/** A result from CI or a list of commits is soon an old one. */
const OLD_MS = 24 * 3_600_000;

async function main(args: string[]): Promise<number> {
  const { positionals: [command, ...more], values: v } = parseArgs({ args, allowPositionals: true, options: {
    out: { type: 'string' }, snapshot: { type: 'string' }, plan: { type: 'string', default: PLACES.plan }, order: { type: 'string', default: PLACES.order }, receipt: { type: 'string', default: PLACES.receipt },
    folder: { type: 'string' }, batch: { type: 'string', multiple: true }, node22: { type: 'string' }, node24: { type: 'string' },
  } });
  if (more.length) throw new AxalError('USAGE', 'one command at a time');
  const json = (path: string): unknown => { try { return JSON.parse(readFileSync(path, 'utf8')) as unknown; } catch { throw new AxalError('FILE_UNREADABLE', 'a file is missing or is no JSON'); } };
  const git = new Git(ROOT), owners = readOwners(readFileSync(join(ROOT, 'AGENTS.md'), 'utf8')), folder = (): string => { if (!v.folder) throw new AxalError('USAGE', '--folder is needed'); return resolve(v.folder); };
  const show = (problems: Problem[]): number => { for (const p of problems) console.log(`${p.code}${p.pull === null ? '' : ` ${p.pull}`}: ${p.why}`); return problems.length ? 1 : 0; };

  if (command === 'snapshot') {
    if (!v.out) throw new AxalError('USAGE', '--out is needed');
    const s = await takeSnapshot(gh, systemClock); writeFileSync(v.out, `${JSON.stringify(s, null, 1)}\n`); console.log(`${s.pulls.length} open pull requests, main is ${s.main.slice(0, 12)}`);
    const missing = s.pulls.filter((p) => !git.commit(p.head));
    if (missing.length) console.log(`Not here yet: ${missing.map((p) => p.number).join(', ')}. Run git fetch origin before the next step.`);
    return 0;
  }
  if (command === 'plan') {
    if (!v.snapshot) throw new AxalError('USAGE', '--snapshot is needed');
    const plan = buildPlan(readSnapshot(json(v.snapshot)), readOrder(json(v.order)), git, owners), out = v.out ?? PLACES.plan;
    saveJson(out, plan); console.log(`${plan.pulls.length} pull requests in ${plan.batches.length} groups. Digest ${plan.digest}`);
    return show([...structureProblems(plan), ...gitProblems(plan, git)]);
  }
  if (command === 'clean') { clean(ROOT, folder()); return 0; }
  const plan = readPlan(json(v.plan));
  if (command === 'verify') {
    if (ageMs(plan.capturedAt, systemClock.nowMs()) > OLD_MS) console.log('This plan is older than a day. Take a new snapshot before you rely on the state of CI and reviews.');
    const found = show([...structureProblems(plan), ...gitProblems(plan, git), ...(v.snapshot ? liveProblems(plan, readSnapshot(json(v.snapshot))) : [])]);
    if (!found) console.log('The plan fits.');
    return found;
  }
  if (command === 'report') {
    const saved = existsSync(v.receipt) ? json(v.receipt) as Receipt : null;
    let receipt: Receipt | null = null;
    if (saved) {
      if (saved.planDigest !== plan.digest) console.log('The saved receipt belongs to another plan, so it is not used.');
      else if (Array.isArray(saved.steps) && saved.steps.some((step) => step.tests && step.state === 'passed' && !step.tests.terminal)) {
        console.log('The saved receipt predates terminal test evidence. Rehearse again to use it for the review queue.');
      } else receipt = readReceipt(saved, plan, git);
    }
    writeFileSync(v.out ?? PLACES.report, renderReport(plan, receipt));
    const all = readiness(plan, receipt && rehearsedFrom(receipt)); for (const s of ['ready_to_merge', 'ready_for_review', 'blocked'] as const) console.log(`${s}: ${all.filter((x) => x.state === s).map((x) => x.number).join(', ') || 'none'}`);
    return 0;
  }
  if (command === 'rehearse') {
    const batches = v.batch ?? plan.batches.map((b) => b.id);
    if (!v.folder) {
      const found = show([...structureProblems(plan), ...gitProblems(plan, git)]);
      for (const b of plan.batches.filter((x) => batches.includes(x.id))) console.log(`${b.id}: ${b.pulls.join(', ')}`);
      console.log('Nothing was done. Give --folder to join these commits in a worktree there.');
      return found;
    }
    const nodes = Object.fromEntries([['22.24.0', v.node22], ['24.24.0', v.node24]].filter((x): x is [string, string] => x[1] !== undefined));
    for (const bin of Object.values(nodes)) if (!isAbsolute(bin)) throw new AxalError('USAGE', 'give the folder that holds node with its full path');
    const stop = new AbortController(); for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => { stop.abort(); });
    const r = new Rehearsal({ repository: ROOT, folder: folder(), plan, owners, clock: systemClock, batches, nodes, signal: stop.signal, say: (l) => { console.log(l); } });
    console.log(r.open() === 'resumed' ? 'Going on with the rehearsal in this folder.' : 'A new worktree was made.');
    r.join(); await r.check();
    const receipt = r.receipt(), out = v.out ?? join(folder(), 'receipt.json');
    saveJson(out, receipt); console.log(`${receipt.verdict}${receipt.reasons.length ? `: ${receipt.reasons.join(', ')}` : ''}`);
    return receipt.verdict === 'green' ? 0 : 1;
  }
  throw new AxalError('USAGE', 'snapshot, plan, verify, rehearse, report or clean');
}
try { process.exitCode = await main(process.argv.slice(2)); } catch (e) { console.error(e instanceof AxalError ? `${e.code}: ${e.message}` : 'it did not work'); process.exitCode = 2; }
