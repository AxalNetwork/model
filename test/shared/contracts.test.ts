import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assertRecord, compileSchema, CONTRACT_KINDS, decisionRefusal, parseRecord, recordDigest, seal, validateRecord, type Decision, type Draft } from '#shared';
import { claim, decision, POLICY, PROJECT, task, T0, T1, T2, valid } from '#test-support/records';

const dir = new URL('../../fixtures/contracts/v1/', import.meta.url);
type Manifest = { fixtures: Record<string, { expect: string; digest: string }> };
const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8')) as Manifest;

test('every published fixture gets its recorded verdict', () => {
  const files = readdirSync(dir).filter((f) => f !== 'manifest.json');
  assert.ok(files.length >= 50);
  for (const file of files) {
    const result = parseRecord(readFileSync(new URL(file, dir), 'utf8'), { project: PROJECT });
    assert.equal(result.ok ? 'OK' : result.issues[0]?.code, manifest.fixtures[file.replace('.json', '')]?.expect, file);
  }
});

test('each kind has the five required examples', () => {
  for (const kind of CONTRACT_KINDS) for (const name of ['valid', 'missing-field', 'wrong-project', 'tampered', 'future-version']) assert.ok(manifest.fixtures[`${kind}.${name}`], `${kind}.${name}`);
});

test('sealing is deterministic and does not depend on key order', () => {
  assert.equal(task().digest, task().digest);
  const { digest, ...body } = task();
  assert.equal(recordDigest(Object.fromEntries(Object.entries(body).reverse())), digest);
});

test('sealing refuses an invalid draft', () => {
  assert.throws(() => task({ writePaths: ['/etc/passwd'] }), { code: 'SCHEMA_INVALID' });
  assert.throws(() => seal<'Claim'>({ ...claim(), evidenceState: 'verified', basis: 'model_inference' } as Draft<'Claim'>), { code: 'SCHEMA_INVALID' });
});

test('repository paths cannot escape or be absolute', () => {
  for (const path of ['..', '../x', 'a/../b', './a', 'a/./b', '/a', 'a//b', 'a\\b', 'a\u0000b', '']) assert.throws(() => task({ readPaths: [path] }), { code: 'SCHEMA_INVALID' }, JSON.stringify(path));
  for (const path of ['a', 'a/', '.github/workflows/x.yml', 'a/..b', 'a/b..', 'src/[id].tsx', '...']) assert.ok(task({ readPaths: [path] }), path);
});

test('kind lookups ignore inherited names, and an expected kind is enforced', () => {
  for (const kind of ['constructor', '__proto__', 'toString', 'Artifact']) assert.equal(firstCode({ ...task(), kind }), 'UNKNOWN_KIND');
  const result = validateRecord(task(), { project: PROJECT, kind: 'Review' });
  assert.equal(result.ok, false);
});

test('non-JSON and oversized input is refused before schema checks', () => {
  assert.equal(firstCode(undefined), 'NOT_CANONICAL');
  assert.equal(firstCode([]), 'SCHEMA_INVALID');
  assert.equal(firstCode({ ...task(), objective: 'x'.repeat(300_000) }), 'RECORD_TOO_LARGE');
  const bad = parseRecord('{', { project: PROJECT });
  assert.equal(bad.ok ? 'OK' : bad.issues[0]?.code, 'INVALID_JSON');
  assert.throws(() => assertRecord(null, { project: PROJECT }), { code: 'SCHEMA_INVALID' });
});

test('a leak is reported without repeating the value', () => {
  const secret = `ghp_${'a1B2'.repeat(10)}`;
  const result = validateRecord({ ...task(), objective: secret }, { project: PROJECT });
  assert.ok(!result.ok);
  assert.equal(result.issues[0]?.code, 'SECRET_DETECTED');
  assert.ok(!JSON.stringify(result.issues).includes(secret));
});

test('a decision covers only its exact subject, action, policy and time window', () => {
  const subject = task();
  const use = { subject, action: 'task.run', policyVersion: POLICY, now: T1 };
  const d: Decision = decision();
  assert.equal(decisionRefusal(d, use), null);
  assert.equal(decisionRefusal(d, { ...use, now: T2 }), 'EXPIRED');
  assert.equal(decisionRefusal(d, { ...use, now: '2026-12-24T11:59:59.999Z' }), 'NOT_YET_VALID');
  assert.equal(decisionRefusal(d, { ...use, action: 'task.publish' }), 'ACTION_NOT_GRANTED');
  assert.equal(decisionRefusal(d, { ...use, policyVersion: 'policy-2027' }), 'POLICY_CHANGED');
  assert.equal(decisionRefusal(d, { ...use, subject: task({ title: 'Changed after approval' }) }), 'SUBJECT_CHANGED');
  assert.equal(decisionRefusal(d, { ...use, subject: { ...subject, project: 'other' } }), 'SCOPE_MISMATCH');
  assert.equal(decisionRefusal(decision({ outcome: 'denied', actions: [], expiresAt: null }), use), 'NOT_APPROVED');
});

test('a module schema can use the shared definitions and nothing remote', () => {
  const check = compileSchema({ $id: 'https://axal.vc/model/test.schema.json', type: 'object', properties: { d: { $ref: 'https://axal.vc/model/contracts/v1/common.schema.json#/$defs/Digest' } }, required: ['d'], additionalProperties: false });
  assert.equal(check({ d: task().digest }).length, 0);
  assert.equal(check({ d: 'x', e: 1 }).length, 2);
  assert.throws(() => compileSchema({ $ref: 'https://example.com/remote.json' }));
});

test('valid builders stay valid at their own timestamps', () => {
  for (const kind of CONTRACT_KINDS) assert.equal(firstCode(valid[kind]()), 'OK');
  assert.ok(T0 < T1);
});

function firstCode(value: unknown): string {
  const result = validateRecord(value, { project: PROJECT });
  return result.ok ? 'OK' : (result.issues[0]?.code ?? 'none');
}
