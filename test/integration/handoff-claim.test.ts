/** The claim on an issue across processes: one draft, whoever looks and whenever. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ManualClock, openDatabase } from '#shared';
import { START, World } from '../../security/testing.ts';
import { HandoffDesk, type DraftPort } from '../../src/github/handoff/index.ts';
import { CONFIG, HandoffWorld, ISSUE } from '../../src/github/handoff/testing.ts';

/** A second desk over the same database. */
const second = (w: HandoffWorld, drafts: DraftPort = w.drafts): HandoffDesk => new HandoffDesk({ db: w.world.db, clock: w.world.clock, engine: w.world.engine, config: CONFIG, reader: { read: async () => ({ ...w.state, readAt: w.world.now() }) }, drafts });
const rows = (w: HandoffWorld): unknown[] => w.world.db.all('SELECT state, draft_id FROM handoff_drafts').map((r) => [r['state'], r['draft_id']]);

test('nobody releases a claim while its draft is being created', async () => {
  const w = new HandoffWorld(), bundle = await w.prepared(), approval = w.approve(bundle.packet);
  let answer: unknown;
  w.drafts.before = async () => { answer = await second(w).reconcile(ISSUE); };
  const published = await w.publish(bundle, approval);
  assert.ok(published.ok);
  assert.deepEqual([answer, rows(w), w.drafts.created.length], [{ state: 'unknown' }, [['done', published.draftId]], 1]);
});

test('an old look cannot release a newer claim', async () => {
  const w = new HandoffWorld(), bundle = await w.prepared(), approval = w.approve(bundle.packet);
  w.drafts.failure = 'refused';
  assert.equal((await w.publish(bundle, approval)).ok, false);
  w.drafts.failure = 'none';
  let answer = (_: null): void => {};
  const slow = second(w, { createDraft: () => Promise.reject(new Error('unused')), find: () => new Promise((resolve) => { answer = resolve; }) }).reconcile(ISSUE);
  // Meanwhile somebody else settles the first attempt, and the packet is sent again.
  assert.deepEqual(await w.desk.reconcile(ISSUE), { state: 'not_created' });
  let during: unknown;
  w.drafts.before = async () => { answer(null); during = await slow; };
  const published = await w.publish(bundle, approval);
  assert.ok(published.ok);
  assert.deepEqual([during, rows(w)], [{ state: 'unknown' }, [['done', published.draftId]]]);
});

test('another process can settle a claim only after the process that made it has ended', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-claim-')), path = join(dir, 'state.db'), clock = new ManualClock(START);
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('./handoff-claim-fixture.ts', import.meta.url)), path], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { child.kill('SIGKILL'); });
  await new Promise<void>((resolve, reject) => { child.stdout.on('data', () => { resolve(); }); child.on('exit', () => { reject(new Error('the fixture ended early')); }); });
  const w = new HandoffWorld(new World({ clock, db: openDatabase(path, { clock }) }));
  assert.deepEqual([await w.desk.reconcile(ISSUE), rows(w)], [{ state: 'unknown' }, [['sending', null]]]);
  const ended = new Promise((resolve) => child.on('close', resolve));
  child.kill('SIGKILL');
  await ended;
  assert.deepEqual([await w.desk.reconcile(ISSUE), rows(w)], [{ state: 'not_created' }, []]);
  assert.deepEqual(await w.desk.reconcile(ISSUE), { state: 'nothing_open' });
});
