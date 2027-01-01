import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError } from '#shared';
import { changeSummary, DriveAccessError, GoogleContentReader, GoogleReader, openExport, openPairReviews, privateFile, readiness, readPrivate, readXlsx, rightsIn, runExport, runIntake, verifyLedger, walkApproved, writePrivate, type Authority, type ContentReader, type IntakeConfig, type Manifest } from '../intake/index.ts';
import { RetrievalError } from './error.ts';
import { EvidenceStore } from './store.ts';
import { removeDenied, syncResearch } from './sync.ts';

/**
 * node src/retrieval/sync-cli.ts --db <index> --register register.xlsx --config config.json --scope engineering --export <folder>
 * node src/retrieval/sync-cli.ts --db <index> --register register.xlsx --config config.json --scope engineering --drive
 *
 * `--reviews reviews.json --reviewers reviewers.json` join rows that a signed review calls one source. They give no right to read it.
 * `--drive` reads Google Drive with the token in AXAL_DRIVE_TOKEN, which needs read-only scopes. The index and the manifest
 * stay in a folder outside Git. Standard output holds counts and digests only. Exit code 3 means: run it again later.
 */
async function main(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({ args: argv, options: { db: { type: 'string' }, register: { type: 'string' }, config: { type: 'string' }, scope: { type: 'string' }, reviews: { type: 'string' }, reviewers: { type: 'string' }, export: { type: 'string' }, drive: { type: 'boolean' }, now: { type: 'string' }, 'max-removed-share': { type: 'string' } } });
  if (!v.db || !v.register || !v.config || !v.scope || !v.export === !v.drive) { console.error('usage: sync-cli.ts --db <index> --register <xlsx|json> --config <json> --scope <name> (--export <folder> | --drive)'); return 2; }
  const driveToken = v.drive ? process.env['AXAL_DRIVE_TOKEN'] : undefined;
  if (driveToken && v.now) throw new RetrievalError('Drive import uses the current host time');
  const share = v['max-removed-share'] === undefined ? undefined : Number(v['max-removed-share']);
  if (share !== undefined && !(share >= 0 && share <= 1)) throw new RetrievalError('--max-removed-share is a number from 0 to 1');
  // Rights and register are read and checked before anything is created.
  const config = v.config, register = v.register, now = () => v.now ?? new Date().toISOString();
  const read = (): IntakeConfig => { const c = JSON.parse(readPrivate(config).toString('utf8')) as IntakeConfig; verifyLedger(c.revocations ?? []); if (!Array.isArray(c.decisions ?? []) || !c.purpose || !Array.isArray(c.scope?.approvedFolders)) throw new RetrievalError('the config names no purpose, folders or list of decisions'); return c; };
  const by = openPairReviews(v.reviews, v.reviewers);
  if (driveToken && by?.trust.rights !== 'signed') throw new RetrievalError('Drive import requires the host-pinned reviewer directory with signed rights');
  if (driveToken && !process.env['AXAL_WITHDRAWN_REVIEWS_SEEN']) throw new RetrievalError('Drive import requires the host-pinned withdrawal head');
  const cfg = read(), db = privateFile(v.db, { create: true }), dir = dirname(db), store = new EvidenceStore(db, { lanes: ['research'] });
  try {
    // First of all, so that a missing file or an ended token cannot hold up a withdrawal or a denial.
    const early = store.purge(cfg.revocations ?? [], now());
    const denied = removeDenied(store, { decisions: cfg.decisions ?? [], revocations: cfg.revocations ?? [], purpose: cfg.purpose, now: now() });
    // The config is read again for every check, so a withdrawal written to it during the run counts.
    const authority: Authority = { decisions: () => rightsIn(read(), by?.trust ?? null, by?.withdrawn).decisions, revocations: () => read().revocations ?? [], now };
    const bytes = readPrivate(register), tabs = bytes[0] === 0x50 ? readXlsx(bytes) : JSON.parse(bytes.toString('utf8')).tabs;
    let run: ReturnType<typeof runIntake> & { notOpened?: Record<string, number> }, reader: ContentReader;
    if (v.export) { const e = openExport(v.export); run = runExport(tabs, cfg, e, authority, by); reader = e.reader; } else {
      if (!driveToken) throw new RetrievalError('AXAL_DRIVE_TOKEN is not set');
      const g = new GoogleReader(() => driveToken);
      // Metadata only. Contents are asked for file by file, once the manifest approves them.
      run = runIntake(tabs, { ...cfg, observations: await walkApproved(g, cfg.scope, now()) }, false, by); reader = new GoogleContentReader(g);
    }
    const changes = since(dir, run.manifest);
    const held: ReturnType<EvidenceStore['heldPages']> = [];
    const receipt = await syncResearch({ store, onHeld: (x) => held.push(x), manifest: run.manifest, decisions: authority.decisions, revocations: authority.revocations, reader, now, scope: v.scope, ...(by?.withdrawn ? { withdrawnReviews: by.withdrawn } : {}), ...(share === undefined ? {} : { maxRemovedShare: share }) });
    // Text that went before the run began is part of what this command did.
    receipt.removed += denied + early.sources;
    for (const k of ['sources', 'chunks', 'vectors', 'cachedAnswers'] as const) receipt.withdrawn[k] += early[k];
    // Kept only once it was applied, so the next run is compared with what the index really holds.
    writePrivate(dir, 'manifest.json', run.manifest);
    // For the reviewer: which pages no answer may use, and why. No text of them is kept anywhere.
    writePrivate(dir, 'held.json', [...held, ...store.heldPages()]);
    console.log(JSON.stringify({ register: run.summary, rightsReviewers: run.rightsReviewers, readiness: readiness(run.manifest, authority.decisions()), ...(run.notOpened ? { notOpened: run.notOpened } : {}), changes, sync: receipt }, null, 2));
    return receipt.status === 'complete' ? 0 : 3;
  } finally { store.close(); }
}

/** What changed since the last manifest that was applied. Without one, or with one that cannot be compared, there is nothing to say. */
function since(dir: string, now: Manifest): ReturnType<typeof changeSummary> | null {
  try { return changeSummary(JSON.parse(readPrivate(join(dir, 'manifest.json')).toString('utf8')) as Manifest, now); } catch { return null; }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Only fixed texts are printed. Anything else could quote a private file.
  try { process.exitCode = await main(process.argv.slice(2)); } catch (e) { console.error(`sync failed: ${e instanceof AxalError || e instanceof DriveAccessError ? e.message : e instanceof SyntaxError ? 'input is not valid JSON' : 'an input could not be read'}`); process.exitCode = 1; }
}
