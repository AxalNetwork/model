/** Operator commands. Each one is local, and none can approve anything. See docs/operations/README.md. */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { AxalError, openDatabase, systemClock } from '#shared';
import { withdrawnAuthority } from '../../security/index.ts';
import { operatorEngine } from './engine.ts';
import { applyRevocations, createSnapshot, readRevocations, restoreSnapshot, snapshotsToRetire, STATE_FILE, verifySnapshot } from './snapshot.ts';
import { openState, status } from './status.ts';

const USAGE = `Usage: npm run ops -- <command> [options]
  init                                        create empty state
  status                                      check the installation
  halt --reason <text>                        stop all work now
  backup --id <name>                          copy the state to backups/<name>
  verify --id <name>                          check a backup and print its digest
  restore --id <name> --approved <digest> --revocations <file>
  revoke --revocations <file>                 delete revoked records, cancel plans that cite them
  withdrawn                                   list the principals, keys, tools and connections that lost their authority
  retire --revocations <file> [--days 30]     list backups that should be deleted
Options: --dir <folder> (default .axal), --project <name>, --policy <version>, --actor <id>`;

const { values: o, positionals } = parseArgs({ allowPositionals: true, options: {
  dir: { type: 'string', default: '.axal' }, project: { type: 'string', default: 'studioos-engineering' }, policy: { type: 'string', default: 'policy-unset' }, actor: { type: 'string', default: 'human:operator' },
  id: { type: 'string' }, reason: { type: 'string' }, approved: { type: 'string' }, revocations: { type: 'string' }, days: { type: 'string', default: '30' },
} });
const need = (name: 'id' | 'reason' | 'approved' | 'revocations'): string => { const v = o[name]; if (!v) throw new AxalError('USAGE', `--${name} is required`); return v; };
const clock = systemClock;
const operator = { project: o.project, policyVersion: o.policy, clock, actorId: o.actor };
const path = join(o.dir, STATE_FILE);
const backups = join(o.dir, 'backups');
const backupPath = (): string => { const id = need('id'); if (!/^[a-z0-9-]{1,64}$/.test(id)) throw new AxalError('USAGE', 'an id has only a-z, 0-9 and -'); return join(backups, id); };

const days = (): number => { if (!/^[0-9]{1,5}$/.test(o.days)) throw new AxalError('USAGE', '--days is a whole number'); return Number(o.days); };

const commands: Record<string, () => unknown> = {
  init: () => { mkdirSync(o.dir, { recursive: true, mode: 0o700 }); const db = openDatabase(path, { clock }); operatorEngine(db, operator); db.close(); return { state: path }; },
  status: () => { const checks = status(path, { clock, project: o.project, policyVersion: o.policy, nodeVersion: process.version }); if (checks.some((c) => c.state === 'failed')) process.exitCode = 1; return checks; },
  halt: () => { const db = openState(path, clock); try { return operatorEngine(db, operator).halt({ actorId: o.actor, reason: need('reason') }); } finally { db.close(); } },
  backup: async () => { backupPath(); const db = openState(path, clock); try { return await createSnapshot(db, backups, { id: need('id'), project: o.project, clock }); } finally { db.close(); } },
  verify: () => verifySnapshot(backupPath(), o.project),
  restore: () => restoreSnapshot(backupPath(), path, { ...operator, approvedDigest: need('approved'), revocations: readRevocations(need('revocations')) }),
  revoke: () => { const revocations = readRevocations(need('revocations')); const db = openState(path, clock); try { return applyRevocations(db, { ...operator, revocations }); } finally { db.close(); } },
  withdrawn: () => { const db = openState(path, clock); try { return withdrawnAuthority(db); } finally { db.close(); } },
  retire: () => snapshotsToRetire(backups, { project: o.project, clock, revocations: readRevocations(need('revocations')), maxAgeMs: days() * 86_400_000 }),
};
try {
  const run = Object.hasOwn(commands, positionals[0] ?? '') ? commands[positionals[0] as string] : undefined;
  if (!run) { console.log(USAGE); process.exitCode = positionals.length ? 2 : 0; } else console.log(JSON.stringify(await run(), null, 2));
} catch (error) {
  console.error(error instanceof AxalError ? `${error.code}: ${error.message}` : 'UNEXPECTED: the command failed');
  process.exitCode = error instanceof AxalError && error.code === 'USAGE' ? 2 : 1;
}
