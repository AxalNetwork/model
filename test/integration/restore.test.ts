/** A snapshot is older than what was withdrawn since. A restore must not give any of it back. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { AxalError, ManualClock, nowUtc, openDatabase } from '#shared';
import { withdrawnAuthority } from '../../security/index.ts';
import { PROJECT, START, World } from '../../security/testing.ts';
import { createSnapshot, operatorEngine, restoreSnapshot, type RevocationList } from '../../src/operations/index.ts';

const WANTED = { capabilities: ['source.read'], resources: [{ type: 'path' as const, id: 'src/' }], dataClasses: ['public_source' as const] };
const FILE = { type: 'path' as const, id: 'src/a.ts', dataClass: 'public_source' as const };
const code = (work: () => unknown): string => { try { work(); return 'OK'; } catch (e) { return e instanceof AxalError ? e.code : String(e); } };

test('a restore gives back nothing that was withdrawn after the snapshot', async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-restore-')), clock = new ManualClock(START);
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const w = new World({ clock, db: openDatabase(join(dir, 'state.sqlite'), { clock }) });
  operatorEngine(w.db, { project: PROJECT, policyVersion: w.policy.version, clock, actorId: 'human:operator-1' });
  // Neither its approver nor its holder loses anything later, so only the grant itself can stop it.
  const old = w.bundle(w.grant('agent:writer-1', WANTED), 'human:approver-2'), { grant } = old;
  assert.ok(w.engine.admitGrant(old).ok);
  assert.equal(w.engine.authorize(w.signed(grant, 'source.read', FILE)).allowed, true);
  const { decision, attestation } = w.decide({ kind: 'Artifact', id: grant.id, digest: grant.digest }, {}, 'human:approver-2');
  assert.ok(w.engine.admitDecision(decision, attestation).ok);
  const manifest = await createSnapshot(w.db, join(dir, 'backups'), { id: 'before', project: PROJECT, clock });

  // Afterwards the grant, a person and a key lose their authority.
  clock.advance(1000);
  const key = w.sign('agent:reader-1', 'request', grant.digest).keyId;
  for (const target of [{ type: 'grant' as const, id: grant.id }, { type: 'principal' as const, id: 'human:approver-1' }, { type: 'key' as const, id: key }, { type: 'tool' as const, id: 'tool.read' }, { type: 'connection' as const, id: 'main' }]) assert.ok(w.revoke(target, 'human:approver-2').ok, target.type);
  const authority = withdrawnAuthority(w.db);
  assert.deepEqual(authority, [{ type: 'principal', id: 'human:approver-1' }, { type: 'key', id: key }, { type: 'tool', id: 'tool.read' }, { type: 'connection', id: 'main' }]);
  w.db.close();

  const list: RevocationList = { project: PROJECT, asOf: nowUtc(clock), revoked: [] };
  const restore = (name: string, revocations: RevocationList) => restoreSnapshot(join(dir, 'backups', 'before'), join(dir, name), { project: PROJECT, policyVersion: w.policy.version, clock, actorId: 'human:operator-1', approvedDigest: manifest.digest, revocations });
  assert.equal(code(() => restore('without.sqlite', list)), 'REVOCATIONS_REQUIRED');
  assert.equal(code(() => restore('typo.sqlite', { ...list, authority: [{ type: 'key' as const, id: 'not a key' }] })), 'REVOCATIONS_REQUIRED');
  restore('restored.sqlite', { ...list, authority });

  const later = new World({ clock, db: openDatabase(join(dir, 'restored.sqlite'), { clock }) });
  t.after(() => { later.db.close(); });
  const answer = later.engine.authorize(w.signed(grant, 'source.read', FILE));
  assert.equal(answer.allowed ? 'OK' : answer.code, 'PROJECT_HALTED');
  assert.deepEqual(later.engine.usableDecision(decision.id), { ok: false, code: 'APPROVAL_REVOKED' });
  assert.deepEqual([later.engine.mayDecide('human:approver-1', 'grant.issue'), later.engine.isRevoked('key', key), later.engine.isRevoked('tool', 'tool.read'), later.engine.isRevoked('connection', 'main')], [false, true, true, true]);

  // The people who are left can start again, without the withdrawn key.
  clock.advance(1);
  const fresh = (to: string) => w.bundle(w.grant(to, WANTED), 'human:approver-2');
  const other = fresh('agent:writer-1'), same = fresh('agent:reader-1');
  assert.deepEqual([later.engine.admitGrant(other).ok, later.engine.admitGrant(same).ok, later.engine.admitGrant(w.bundle(w.grant('agent:writer-1', WANTED))).ok], [true, true, false]);
  assert.equal(later.engine.authorize(w.signed(other.grant, 'source.read', FILE)).allowed, true);
  const refused = later.engine.authorize(w.signed(same.grant, 'source.read', FILE));
  assert.equal(refused.allowed ? 'OK' : refused.code, 'KEY_REVOKED');
});
