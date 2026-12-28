/** `status` looks at state and changes nothing, whatever it finds (#92). The command itself runs here, not only its functions. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ManualClock, nowUtc, openDatabase, sha256 } from '#shared';
import { PROJECT, START, World } from '../../security/testing.ts';
import { withdrawnAuthority } from '../../security/index.ts';
import { approvedPlan, harness, rootTask } from '../planner/testing.ts';
import { createSnapshot, operatorEngine, restoreSnapshot, STATE_FILE, status, type Check } from './index.ts';

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
const ops = (dir: string, ...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--dir', dir], { encoding: 'utf8' });
const look = (dir: string): { exit: number | null; checks: Check[] } => { const r = ops(dir, 'status'); return { exit: r.status, checks: r.stdout ? JSON.parse(r.stdout) as Check[] : [] }; };
const codes = (checks: Check[]): string[] => checks.slice(1).map((c) => `${c.name} ${c.code}`);
const folder = (t: TestContext): string => { const dir = mkdtempSync(join(tmpdir(), 'axal-status-')); t.after(() => { rmSync(dir, { recursive: true, force: true }); }); return dir; };
const raw = (dir: string, sql: string): void => { const db = new DatabaseSync(join(dir, STATE_FILE)); db.exec(sql); db.close(); };

/** Everything in the folder: names, contents, times and modes. */
const picture = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort().map((name) => {
  const s = statSync(join(dir, name), { bigint: true });
  return [name, s.mode, s.ino, s.mtimeNs, s.isFile() ? sha256(readFileSync(join(dir, name))) : 'folder'].join(' ');
});
/** Two looks give one answer and leave every byte, time and mode as it was. */
function twice(dir: string): { exit: number | null; codes: string[]; checks: Check[] } {
  const before = picture(dir), first = look(dir), second = look(dir);
  assert.deepEqual(second, first);
  assert.deepEqual(picture(dir), before, 'nothing was created or changed');
  return { exit: first.exit, codes: codes(first.checks), checks: first.checks };
}
/** State with one running plan and one approved plan, closed. */
function installed(t: TestContext): string {
  const dir = folder(t), h = harness({}, join(dir, STATE_FILE));
  const plan = approvedPlan(h);
  approvedPlan(h, rootTask('second'));
  const [step] = h.engine.ready(plan.id);
  assert.ok(step && h.engine.start({ requestId: 'start', taskId: step.task.id, actorId: step.assignee, ttlMs: 60_000 }).ok);
  h.db.close();
  return dir;
}
/** Exactly what the first version of the planner left behind. */
const OLDER = "DELETE FROM schema_migrations WHERE module = 'planner' AND id > 1; DROP TABLE planner_fence_floor; ALTER TABLE planner_steps DROP COLUMN decision_id; ALTER TABLE planner_plans DROP COLUMN erased;";

test('current state is described as the planner itself describes it, and stays as it was', (t) => {
  const dir = installed(t);
  const seen = twice(dir);
  assert.deepEqual([seen.exit, seen.codes, seen.checks[3]?.detail], [0, ['state OK', 'halt OK', 'plans OK'], '2 plans, 1 running, 0 need reconciliation']);
  assert.equal(ops(dir, 'halt', '--reason', 'A test.').status, 0);
  raw(dir, "UPDATE planner_steps SET state = 'unknown' WHERE attempt = 1");
  const halted = twice(dir);
  assert.deepEqual([halted.exit, halted.codes, halted.checks[3]?.detail], [0, ['state OK', 'halt HALTED', 'plans PLANS_UNKNOWN'], '2 plans, 0 running, 1 need reconciliation']);
  const db = openDatabase(join(dir, STATE_FILE), { clock: new ManualClock(START) });
  const engine = operatorEngine(db, { project: PROJECT, policyVersion: 'x', clock: new ManualClock(START), actorId: 'human:operator' });
  assert.deepEqual([engine.haltId(), engine.planIds().filter((id) => engine.planState(id) === 'unknown').length], [halted.checks[2]?.detail, 1]);
  db.close();
});

test('older state is reported and not migrated, and only an upgrade after a backup changes it', (t) => {
  const dir = installed(t);
  raw(dir, OLDER);
  const seen = twice(dir);
  assert.deepEqual([seen.exit, seen.codes], [1, ['state OK', 'schema MIGRATION_REQUIRED']]);
  const refused = (...args: string[]): string => { const before = picture(dir), r = ops(dir, ...args); assert.equal(r.status, 1); assert.deepEqual(picture(dir), before); return r.stderr.split(':')[0]!; };
  writeFileSync(join(dir, 'list.json'), JSON.stringify({ project: 'studioos-engineering', asOf: START, revoked: [] }));
  assert.deepEqual([refused('init'), refused('upgrade', '--id', 'none'), refused('revoke', '--revocations', join(dir, 'list.json'))], ['MIGRATION_REQUIRED', 'BACKUP_MISSING', 'MIGRATION_REQUIRED']);
  assert.equal(ops(dir, 'backup', '--id', 'before').status, 0);
  assert.deepEqual(look(dir).checks[2]?.code, 'MIGRATION_REQUIRED', 'a backup does not migrate either');
  const done = ops(dir, 'upgrade', '--id', 'before');
  assert.deepEqual([(JSON.parse(done.stdout) as { before: string; after: string }).before, (JSON.parse(done.stdout) as { after: string }).after], ['pending', 'current'], done.stderr);
  const after = twice(dir);
  assert.deepEqual([after.exit, after.codes, after.checks[3]?.detail], [0, ['state OK', 'halt OK', 'plans OK'], '2 plans, 1 running, 0 need reconciliation']);
  // The way back: the backup still holds the older state, and it can be restored.
  assert.equal(look(join(dir, 'backups', 'before')).checks[2]?.code, 'MIGRATION_REQUIRED');
});

test('the emergency stop also works on older state', (t) => {
  const dir = installed(t);
  raw(dir, OLDER);
  assert.equal(ops(dir, 'halt', '--reason', 'Older state.').status, 0);
  assert.equal(look(dir).checks[2]?.code, 'HALTED');
});

test('newer and changed state are told apart, and nothing touches them', (t) => {
  const dir = installed(t);
  raw(dir, "INSERT INTO schema_migrations VALUES ('planner', 4, 'later', 'sha256:x', '2027-01-01T00:00:00.000Z')");
  const cases: [string, string][] = [['', 'schema SCHEMA_NEWER'], ["UPDATE schema_migrations SET checksum = 'sha256:y' WHERE module = 'records'", 'schema SCHEMA_CHANGED']];
  for (const [sql, code] of cases) {
    if (sql) raw(dir, sql);
    const seen = twice(dir);
    assert.deepEqual([seen.exit, seen.codes], [1, ['state OK', code]]);
    for (const command of [['init'], ['halt', '--reason', 'x']]) { const before = readFileSync(join(dir, STATE_FILE)); assert.match(ops(dir, ...command).stderr, /^MIGRATION_DRIFT/); assert.ok(before.equals(readFileSync(join(dir, STATE_FILE)))); }
  }
});

test('missing, empty, foreign and damaged files are findings, and none is created or repaired', (t) => {
  const dir = folder(t), file = join(dir, STATE_FILE);
  const seen = (): [number | null, string[]] => { const s = twice(dir); return [s.exit, s.codes]; };
  assert.deepEqual(seen(), [1, ['state STATE_MISSING']]);
  assert.equal(look(join(dir, 'no-folder')).checks[1]?.code, 'STATE_MISSING');
  assert.equal(existsSync(join(dir, 'no-folder')), false);
  writeFileSync(file, '');
  assert.deepEqual(seen(), [1, ['state OK', 'schema MIGRATION_REQUIRED']]);
  writeFileSync(file, 'not a database '.repeat(1000));
  assert.deepEqual(seen(), [1, ['state STORAGE_CORRUPT']]);
  rmSync(file); mkdirSync(file);
  assert.deepEqual(seen(), [1, ['state STORAGE_UNREADABLE']]);

  const damaged = installed(t), bytes = readFileSync(join(damaged, STATE_FILE));
  bytes.fill(0xff, 8192, 8192 + 2048);
  writeFileSync(join(damaged, STATE_FILE), bytes);
  assert.deepEqual(twice(damaged).codes, ['state STORAGE_CORRUPT']);
  const edited = installed(t);
  raw(edited, "UPDATE planner_plans SET body = replace(body, 'worktree', 'elsewhere')");
  assert.deepEqual(twice(edited).codes, ['state STORAGE_CORRUPT'], 'a plan that does not match its digest');
});

test('a folder and a file without write permission are enough to look', (t) => {
  const dir = installed(t), file = join(dir, STATE_FILE), root = process.geteuid?.() === 0;
  // Permissions do not hold for root, so the look runs as somebody else.
  const asNobody = (): string => {
    if (root) process.seteuid!(65534);
    try { return codes(status(file, { clock: new ManualClock(START), nodeVersion: process.version })).join(', '); } finally { if (root) process.seteuid!(0); }
  };
  chmodSync(file, 0o444); chmodSync(dir, 0o555);
  try {
    const before = picture(dir);
    assert.equal(asNobody(), 'state OK, halt OK, plans OK');
    chmodSync(file, 0o000);
    assert.equal(asNobody(), 'state STORAGE_UNREADABLE');
    chmodSync(file, 0o444);
    assert.deepEqual(picture(dir), before);
  } finally { chmodSync(dir, 0o755); }
});

test('a look during a write sees one consistent moment, and a locked file is busy and not damaged', async (t) => {
  const dir = installed(t), file = join(dir, STATE_FILE);
  // Each round halts and lifts in one commit, so no reader may ever see half of it.
  const writer = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(${JSON.stringify(file)}); db.exec('PRAGMA busy_timeout = 5000');
    console.log('ready'); let on = true; process.stdin.on('end', () => { on = false; }).resume();
    let n = 0; const round = () => { db.exec("BEGIN IMMEDIATE; INSERT INTO planner_halts VALUES ('h" + n + "', 'd', 'a', 'r', 't', NULL); UPDATE planner_halts SET cleared_by = 'x' WHERE id = 'h" + n + "'; COMMIT"); n += 1; if (on) setImmediate(round); else { db.close(); console.log(n); } }; round();`], { stdio: ['pipe', 'pipe', 'inherit'] });
  let said = '';
  writer.stdout.on('data', (x: Buffer) => { said += x.toString(); });
  await new Promise((done) => { writer.stdout.once('data', done); });
  const clock = new ManualClock(START), looks = Array.from({ length: 40 }, () => codes(status(file, { clock, nodeVersion: process.version })).join(', '));
  writer.stdin.end();
  await new Promise((done) => { writer.once('close', done); });
  assert.deepEqual([...new Set(looks)], ['state OK, halt OK, plans OK']);
  assert.ok(Number(said.trim().split('\n').at(-1)) > 1, 'the writer wrote meanwhile');

  const held = new DatabaseSync(file);
  held.exec('PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE; CREATE TABLE half (a)');
  const started = performance.now(), found = codes(status(file, { clock, nodeVersion: process.version }));
  held.exec('ROLLBACK'); held.close();
  assert.deepEqual(found, ['state STORAGE_BUSY']);
  assert.ok(performance.now() - started < 15_000, 'the wait for a lock is limited');
});

test('a look at restored state gives nothing back, and says so', async (t) => {
  const dir = folder(t), clock = new ManualClock(START), file = join(dir, STATE_FILE);
  const w = new World({ clock, db: openDatabase(join(dir, 'live.sqlite'), { clock }) });
  operatorEngine(w.db, { project: PROJECT, policyVersion: w.policy.version, clock, actorId: 'human:operator-1' });
  const granted = w.bundle(w.grant('agent:writer-1', { capabilities: ['source.read'], resources: [{ type: 'path', id: 'src/' }], dataClasses: ['public_source'] }), 'human:approver-2');
  assert.ok(w.engine.admitGrant(granted).ok);
  const manifest = await createSnapshot(w.db, join(dir, 'b'), { id: 'before', project: PROJECT, clock });
  assert.ok(w.revoke({ type: 'principal', id: 'human:approver-1' }, 'human:approver-2').ok);
  const authority = withdrawnAuthority(w.db);
  w.db.close();
  restoreSnapshot(join(dir, 'b', 'before'), file, { project: PROJECT, policyVersion: w.policy.version, clock, actorId: 'human:operator-1', approvedDigest: manifest.digest, revocations: { project: PROJECT, asOf: nowUtc(clock), revoked: [], authority } });
  const seen = twice(dir);
  assert.deepEqual([seen.exit, seen.codes], [0, ['state OK', 'halt HALTED', 'plans OK']]);
  const before = picture(dir), listed = ops(dir, 'withdrawn');
  assert.deepEqual([JSON.parse(listed.stdout), picture(dir)], [authority, before], 'listing what was withdrawn changes nothing either');
  const later = new World({ clock, db: openDatabase(file, { clock }) });
  const answer = later.engine.authorize(w.signed(granted.grant, 'source.read', { type: 'path', id: 'src/a.ts', dataClass: 'public_source' }));
  assert.deepEqual([answer.allowed, later.engine.mayDecide('human:approver-1', 'grant.issue')], [false, false]);
  later.db.close();
});

test('a crash that left a log is read with its log', (t) => {
  const dir = installed(t), copy = folder(t);
  const db = new DatabaseSync(join(dir, STATE_FILE));
  db.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO planner_halts VALUES ('only-in-the-log', 'd', 'a', 'r', 't', NULL)");
  cpSync(dir, copy, { recursive: true }); // what a power cut leaves behind
  db.close();
  assert.ok(statSync(join(copy, `${STATE_FILE}-wal`)).size > 0);
  const main = readFileSync(join(copy, STATE_FILE));
  assert.deepEqual([look(copy).checks[2]?.detail, look(copy).checks[2]?.code], ['only-in-the-log', 'HALTED']);
  assert.ok(main.equals(readFileSync(join(copy, STATE_FILE))), 'the log was not written into the file');
});
