import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError } from '#shared';
import { DriveAccessError, GoogleContentReader, GoogleReader, openExport, privateDir, readXlsx, runIntake, walkApproved, writePrivate, type IntakeConfig } from '../intake/index.ts';
import { RetrievalError } from './error.ts';
import { EvidenceStore } from './store.ts';
import { syncResearch } from './sync.ts';

/**
 * node src/retrieval/sync-cli.ts --db <index> --register register.xlsx --config config.json --scope engineering --export <folder>
 * node src/retrieval/sync-cli.ts --db <index> --register register.xlsx --config config.json --scope engineering --drive
 *
 * `--drive` reads Google Drive with the token in AXAL_DRIVE_TOKEN, which needs read-only scopes. The index and the manifest
 * stay in a folder outside Git. Standard output holds counts and digests only. Exit code 3 means: run it again later.
 */
async function main(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({ args: argv, options: { db: { type: 'string' }, register: { type: 'string' }, config: { type: 'string' }, scope: { type: 'string' }, export: { type: 'string' }, drive: { type: 'boolean' }, now: { type: 'string' }, 'max-removed-share': { type: 'string' } } });
  if (!v.db || !v.register || !v.config || !v.scope || !v.export === !v.drive) { console.error('usage: sync-cli.ts --db <index> --register <xlsx|json> --config <json> --scope <name> (--export <folder> | --drive)'); return 2; }
  const share = v['max-removed-share'] === undefined ? undefined : Number(v['max-removed-share']);
  if (share !== undefined && !(share >= 0 && share <= 1)) throw new RetrievalError('--max-removed-share is a number from 0 to 1');
  const dir = privateDir(dirname(v.db)), config = v.config, now = () => v.now ?? new Date().toISOString();
  const read = (): IntakeConfig => JSON.parse(readFileSync(config, 'utf8'));
  const cfg = read(), store = new EvidenceStore(join(dir, basename(v.db)), { lanes: ['research'] });
  try {
    // First of all, so that a missing file or an ended token cannot hold up a withdrawal.
    store.purge(cfg.revocations ?? [], now());
    const bytes = readFileSync(v.register), tabs = bytes[0] === 0x50 ? readXlsx(bytes) : JSON.parse(bytes.toString('utf8')).tabs;
    let origin: Pick<ReturnType<typeof openExport>, 'observations' | 'reader'>;
    if (v.export) origin = openExport(v.export);
    else {
      const token = process.env['AXAL_DRIVE_TOKEN'];
      if (!token) throw new RetrievalError('AXAL_DRIVE_TOKEN is not set');
      const g = new GoogleReader(() => token);
      origin = { observations: await walkApproved(g, cfg.scope, now()), reader: new GoogleContentReader(g) };
    }
    const { manifest, summary } = runIntake(tabs, { ...cfg, observations: origin.observations });
    writePrivate(dir, 'manifest.json', manifest);
    // The config is read again for every check, so a withdrawal written to it during the run counts.
    const receipt = await syncResearch({ store, manifest, decisions: cfg.decisions ?? [], revocations: () => read().revocations ?? [], reader: origin.reader, now, scope: v.scope, ...(share === undefined ? {} : { maxRemovedShare: share }) });
    console.log(JSON.stringify({ register: summary, sync: receipt }, null, 2));
    return receipt.status === 'complete' ? 0 : 3;
  } finally { store.close(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Only fixed texts are printed. Anything else could quote a private file.
  try { process.exitCode = await main(process.argv.slice(2)); } catch (e) { console.error(`sync failed: ${e instanceof AxalError || e instanceof DriveAccessError ? e.message : e instanceof SyntaxError ? 'input is not valid JSON' : 'an input could not be read'}`); process.exitCode = 1; }
}
