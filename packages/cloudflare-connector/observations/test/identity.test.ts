/** Stored observations of both versions (#218): identity, receipts, repeats and contradictions. All records are invented. */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { digestOf, sha256 } from '../../contracts.ts';
import { shuffled } from '../../testing/many-readings.ts';
import { point } from '../../testing/scenarios.ts';
import { KEY_ID, KEYS, legacyOf, receipt, textOf } from '../../testing/stored-records.ts';
import { ENVIRONMENT_OBSERVATION_SCHEMA, environmentObservationId, legacyObservationId, OBSERVATION_SCHEMA, reconcile, resolveId, toReading, type Observation, type ResourceRef } from '../index.ts';

type Env = ResourceRef['environment'];
const reading = (value = 100, environment: Env = 'development', resource = 'site-dev'): Observation => point({ signal: 'worker.invocations', metric: 'requests', resource, value, environment });
const only = (r: ReturnType<typeof reconcile>) => [r.observations.length, r.withheld.map((w) => w.reason)];

test('version 1 gave two environments one identifier, and current records do not', () => {
  const [dev, staging] = [reading(), reading(100, 'staging')];
  assert.equal(legacyObservationId(dev), legacyObservationId(staging)); assert.notEqual(dev.id, staging.id); assert.notEqual(dev.id, legacyObservationId(dev));
  assert.deepEqual([dev.schemaVersion, legacyOf(dev).schemaVersion], [OBSERVATION_SCHEMA, 'axal.cloudflare.observation/1']);
});
test('a signed old record gets its new identifier, and the original stays as it was', () => {
  const now = reading(); const old = textOf(legacyOf(now)); const signed = receipt([now.resource], [old]); const r = reconcile([old], [signed], KEYS);
  assert.deepEqual(r.observations, [now], 'the same measurement as if it had been read today'); const [alias] = r.aliases;
  assert.deepEqual([alias?.from.id, alias?.to.id, alias?.original, alias?.environment, alias?.stated, alias?.receipts.length], [legacyObservationId(now), now.id, sha256(old), 'development', 'development', 1]);
  const both = reconcile([old, textOf(now)], [signed], KEYS); assert.deepEqual([both.observations, both.withheld], [[now], []], 'read before and after the upgrade is one measurement');
  assert.deepEqual([resolveId(legacyObservationId(now), r), resolveId(now.id, r), resolveId('obs_none', r)], [{ state: 'found', observation: now, through: 'alias' }, { state: 'found', observation: now, through: 'same_id' }, { state: 'unknown' }]);
});
test('the environment comes from the signed scope, never from an alias', () => {
  const now = reading(100, 'staging', 'site-production'); const old = textOf(legacyOf(now, true));
  assert.deepEqual(only(reconcile([old], [], KEYS)), [0, ['RECEIPT_MISSING']]);
  const r = reconcile([old], [receipt([now.resource], [old])], KEYS); assert.deepEqual([r.observations, r.aliases[0]?.stated], [[now], null]);
  assert.deepEqual(only(reconcile([old], [receipt([{ ...now.resource, alias: 'site' }], [old])], KEYS)), [0, ['ENVIRONMENT_MISSING']]);
  for (const other of [{ ...now.resource, account: 'other' }, { ...now.resource, kind: 'queue' as const }]) assert.deepEqual(only(reconcile([old], [receipt([other], [old])], KEYS)), [0, ['ENVIRONMENT_MISSING']]);
});
test('two environments in the signed scopes, or another one in the record, stay unknown', () => {
  const now = reading(); const elsewhere: ResourceRef = { ...now.resource, environment: 'staging' }; const old = textOf(legacyOf(now, true)); const says = textOf(legacyOf(now));
  assert.deepEqual(only(reconcile([old], [receipt([now.resource, elsewhere], [old])], KEYS)), [0, ['ENVIRONMENT_AMBIGUOUS']]);
  assert.deepEqual(only(reconcile([old], [receipt([now.resource], [old]), receipt([elsewhere], [old])], KEYS)), [0, ['ENVIRONMENT_AMBIGUOUS']], 'in two receipts');
  assert.deepEqual(only(reconcile([says], [receipt([elsewhere], [says])], KEYS)), [0, ['ENVIRONMENT_CONTRADICTED']]);
});
test('a changed record or a changed receipt proves nothing', () => {
  const now = reading(); const old = textOf(legacyOf(now)); const signed = receipt([now.resource], [old]); const { privateKey: foreign } = generateKeyPairSync('ed25519');
  const better = textOf({ ...legacyOf(now), value: { state: 'observed', value: 0 } }); assert.deepEqual(only(reconcile([better], [signed], KEYS)), [0, ['RECEIPT_MISSING']]);
  const forged = [{ ...signed, text: signed.text.replace('development', 'production') }, { ...signed, signature: '' }, { ...signed, keyId: 'nobody' }, receipt([now.resource], [old], foreign), receipt([], [old])];
  for (const f of forged) { const r = reconcile([old], [f], KEYS); assert.deepEqual([...only(r), r.invalidReceipts.length], [0, ['RECEIPT_MISSING'], 1]); }
  assert.deepEqual(only(reconcile([old], [forged[0]!, signed], KEYS)), [1, []], 'a forged receipt beside a good one takes nothing away');
  assert.equal(KEY_ID, signed.keyId);
});
test('an identifier that does not belong to its content is refused in both versions', () => {
  const now = reading(); const moved: Observation = { ...now, resource: { ...now.resource, environment: 'production' } }; assert.deepEqual(only(reconcile([textOf(moved)])), [0, ['ID_MISMATCH']]);
  const old = textOf({ ...legacyOf(now), metric: 'errors' }); const r = reconcile([old], [receipt([now.resource], [old])], KEYS); assert.deepEqual([...only(r), r.withheld[0]?.about], [0, ['ID_MISMATCH'], null]);
  const mixed = textOf({ ...legacyOf(now), id: now.id }); assert.deepEqual(only(reconcile([mixed], [receipt([now.resource], [mixed])], KEYS)), [0, ['ID_MISMATCH']], 'an old record with a new identifier');
});
test('one old identifier with two contents stays a conflict, also when both are signed', () => {
  const [dev, staging] = [reading(), reading(7, 'staging')]; const texts = [dev, staging].map((o) => textOf(legacyOf(o))); const receipts = [dev, staging].map((o, i) => receipt([o.resource], [texts[i]!]));
  const r = reconcile(texts, receipts, KEYS); assert.deepEqual(only(r), [0, ['ID_CONTESTED', 'ID_CONTESTED']]); assert.equal(r.aliases.length, 2);
  assert.deepEqual(resolveId(legacyObservationId(dev), r), { state: 'withheld', reasons: ['ID_CONTESTED'] });
  const silent = textOf(legacyOf(dev, true)); const loose = JSON.stringify(Object.fromEntries(Object.entries(legacyOf(dev, true)).reverse())); const twice = reconcile([silent, loose], [receipt([dev.resource], [silent]), receipt([staging.resource], [loose])], KEYS);
  assert.deepEqual(only(twice), [0, ['ID_CONTESTED', 'ID_CONTESTED']], 'one content that two receipts place in two environments');
});
test('a record of today is contested by another content, and not by a copy', () => {
  const now = reading(); const other = textOf({ ...now, value: { state: 'observed', value: 1 } }); assert.deepEqual(only(reconcile([textOf(now), other])), [0, ['ID_CONTESTED', 'ID_CONTESTED']]);
  const again = JSON.stringify(Object.fromEntries(Object.entries(now).reverse())); assert.deepEqual(only(reconcile([textOf(now), again, textOf(now)])), [1, []]);
  const old = textOf({ ...legacyOf(now), value: { state: 'observed', value: 1 } }); const r = reconcile([old, textOf(now)], [receipt([now.resource], [old])], KEYS);
  assert.deepEqual(only(r), [0, ['ID_CONTESTED', 'ID_CONTESTED']], 'an old and a new record of one read that disagree'); assert.equal(resolveId(legacyObservationId(now), r).state, 'withheld');
  const unsigned = reconcile([textOf(legacyOf(now)), other.replace('"value":1}', '"value":100}')]); assert.deepEqual(only(unsigned), [1, ['RECEIPT_MISSING']], 'an unsigned old record does not touch the new one');
});
test('a copy that is written differently needs no receipt of its own', () => {
  const now = reading(); const old = textOf(legacyOf(now)); const loose = JSON.stringify(Object.fromEntries(Object.entries(legacyOf(now)).reverse()));
  assert.deepEqual(only(reconcile([loose, old], [receipt([now.resource], [old])], KEYS)), [1, []]);
  const both = [now.resource, { ...now.resource, environment: 'staging' as const }]; assert.deepEqual(reconcile([loose, old], [receipt([now.resource], [old]), receipt(both, [loose])], KEYS).withheld.map((w) => w.reason), ['ENVIRONMENT_AMBIGUOUS'], 'a receipt that raises a doubt is not silenced');
});
test('a text that is not exactly one record is withheld and named', () => {
  const good = textOf(reading()); const twice = good.replace('"environment":"development"', '"environment":"production","environment":"development"');
  const bad = ['', 'null', '[]', '{}', '{"id":7}', ` ${good}`, twice, good.replace(OBSERVATION_SCHEMA, 'axal.cloudflare.observation/99'), good.replace('"value":100', '"value":"100"'), good.replace('"caveats":[]', '"caveats":[],"note":"\\ud800"'), '['.repeat(20_000)];
  const r = reconcile(bad); assert.deepEqual([r.observations, new Set(r.withheld.map((w) => w.reason)), r.withheld.length], [[], new Set(['RECORD_INVALID']), bad.length]);
});
test('order, repeats and a second start change neither the answer nor its digest', () => {
  const values = Array.from({ length: 12 }, (_, i) => point({ signal: 'worker.invocations', metric: 'requests', resource: 'site-dev', value: i, hoursAgo: i + 1, environment: i % 2 ? 'staging' : 'development' }));
  const old = values.slice(0, 8).map((o, i) => textOf(legacyOf(o, i % 3 === 0))); const receipts = values.slice(0, 6).map((o, i) => receipt([o.resource], [old[i]!])); receipts.push(receipt([values[0]!.resource, values[1]!.resource], [old[0]!, old[2]!]), { ...receipts[0]!, signature: 'AA' }, { ...receipts[1]!, signature: 'AA' }, { ...receipts[2]!, signature: 'AA' });
  const records = [...old, ...values.slice(4).map(textOf), textOf({ ...values[11]!, value: { state: 'observed', value: 99 } }), '{}'];
  const first = reconcile(records, receipts, KEYS); const { digest, ...rest } = first; assert.equal(digest, digestOf(rest)); assert.ok(first.withheld.length > 3 && first.observations.length > 8);
  for (let seed = 1; seed < 15; seed += 1) assert.deepEqual(reconcile(shuffled([...records, ...records.slice(0, seed)], seed), shuffled([...receipts, receipts[seed % 6]!], seed), KEYS), first);
  assert.equal(first.invalidReceipts.length, 3); assert.ok(reconcile([old[1]!], [receipt([values[1]!.resource], [old[1]!]), receipts[1]!, receipt([values[1]!.resource, values[0]!.resource], [old[1]!])], KEYS).observations.length === 0);
  const two = [receipt([values[0]!.resource], [old[0]!]), receipt([values[0]!.resource], [old[0]!, old[2]!]), receipt([values[0]!.resource], [old[0]!, old[4]!])]; const [there, back] = [two, [...two].reverse()].map((x) => reconcile([old[0]!], x, KEYS)); assert.deepEqual(there, back); assert.equal(there?.aliases[0]?.receipts.length, 3);
});
test('nothing takes an old record without reconcile', () => {
  const facts = { repository: 'AxalNetwork/StudioOS', service: 'studioos', host: 'app.example.test', releaseSha: 'a'.repeat(40), servedSha: null };
  assert.throws(() => toReading(legacyOf(reading()) as unknown as Observation, facts, 1), { code: 'IDENTITY_OUTDATED' });
  assert.throws(() => toReading(reading(), facts, 1, legacyOf(reading()) as unknown as Observation), { code: 'IDENTITY_OUTDATED' });
});

test('version 2 scope is read from the original signed receipt before assigning a kind-bound ID', () => {
  const now = reading();
  const old = JSON.stringify({ ...now, schemaVersion: ENVIRONMENT_OBSERVATION_SCHEMA, id: environmentObservationId(now) });
  const signed = receipt([now.resource], [old]);
  const replay = reconcile([old, textOf(now), old], [signed], KEYS);
  assert.deepEqual(replay.observations, [now]);
  assert.deepEqual(resolveId(environmentObservationId(now), replay), { state: 'found', observation: now, through: 'alias' });
  assert.equal(replay.aliases[0]?.original, sha256(old));
  assert.equal(replay.aliases[0]?.from.schema, ENVIRONMENT_OBSERVATION_SCHEMA);
  assert.deepEqual(only(reconcile([old], [], KEYS)), [0, ['RECEIPT_MISSING']]);
  const other = { ...now.resource, kind: 'hostname' as const };
  const changed = old.replace('"kind":"worker"', '"kind":"hostname"');
  assert.deepEqual(only(reconcile([changed], [signed], KEYS)), [0, ['RECEIPT_MISSING']]);
  const disputed = reconcile([old, changed], [signed, receipt([other], [changed])], KEYS);
  assert.deepEqual(only(disputed), [0, ['ID_CONTESTED', 'ID_CONTESTED']]);
});
