import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GenerationStore, type Artifact } from '../generations.ts';
import { sha256, systemClock } from '#shared';
import { deploymentVerdict, observation } from '../observation.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'axal-gen-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const write = (text: string, commit: string, name = 'manifest.json') => async (dir: string): Promise<Artifact[]> => {
  writeFileSync(join(dir, name), text);
  return [{ name, commit, contentDigest: sha256(text) }];
};

describe('generations', () => {
  it('activates a complete generation and keeps the older one readable', async () => {
    const store = new GenerationStore(root, systemClock);
    assert.equal(store.current(), null);
    const first = await store.publish('o/r', A, write('one', A));
    const second = await store.publish('o/r', B, write('two', B));
    assert.equal(store.current()!.id, second.id);
    assert.equal(store.read(first.id).commit, A);
    assert.deepEqual(store.prune([]), [first.id]);
    assert.equal(store.current()!.id, second.id);
  });

  it('keeps the old generation when a build is interrupted at any stage', async () => {
    const store = new GenerationStore(root, systemClock);
    const first = await store.publish('o/r', A, write('one', A));
    await assert.rejects(store.publish('o/r', B, async (dir) => { writeFileSync(join(dir, 'manifest.json'), 'half'); throw new Error('killed'); }), /killed/);
    assert.equal(store.current()!.id, first.id);
    await assert.rejects(store.publish('o/r', B, write('two', B), { beforeActivate: () => { throw new Error('killed late'); } }), /killed late/);
    assert.equal(store.current()!.id, first.id);
    assert.equal((await store.publish('o/r', B, write('two', B))).commit, B);
    assert.equal(store.current()!.commit, B);
    assert.ok(!readdirSync(root).some((name) => name.startsWith('staging-')));
  });

  it('clears a crashed writer’s staging directory and dead lock, but not a live one', async () => {
    const store = new GenerationStore(root, systemClock);
    mkdirSync(join(root, 'staging-dead'));
    writeFileSync(join(root, 'LOCK'), '2147483646');
    await store.publish('o/r', A, write('one', A));
    assert.ok(!existsSync(join(root, 'staging-dead')));
    writeFileSync(join(root, 'LOCK'), String(process.pid));
    await assert.rejects(store.publish('o/r', B, write('two', B)), { code: 'GENERATION_WRITER_BUSY' });
  });

  it('refuses artifacts of different commits, bad names and an empty build', async () => {
    const store = new GenerationStore(root, systemClock);
    await assert.rejects(store.publish('o/r', A, async (dir) => [...await write('one', A)(dir), ...await write('two', B, 'graph.sqlite')(dir)]), { code: 'GENERATION_INCONSISTENT_REVISION' });
    await assert.rejects(store.publish('o/r', A, async () => [{ name: '../x', commit: A, contentDigest: 'x' }]), { code: 'GENERATION_ARTIFACT_NAME' });
    await assert.rejects(store.publish('o/r', A, async () => []), { code: 'GENERATION_EMPTY' });
    await assert.rejects(store.publish('o/r', 'main', write('one', A)), { code: 'GENERATION_NEEDS_FULL_SHA' });
    assert.equal(store.current(), null);
  });

  it('refuses to serve an altered artifact', async () => {
    const store = new GenerationStore(root, systemClock);
    const { id } = await store.publish('o/r', A, write('one', A));
    writeFileSync(store.path(id, 'manifest.json'), 'changed');
    assert.throws(() => store.current(), { code: 'GENERATION_ARTIFACT_ALTERED' });
    writeFileSync(join(root, 'CURRENT'), '../../etc\n');
    assert.throws(() => store.current(), { code: 'GENERATION_ID_REFUSED' });
  });

  it('republishing equal content reuses the generation', async () => {
    const store = new GenerationStore(root, systemClock);
    const first = await store.publish('o/r', A, write('one', A));
    assert.deepEqual(await store.publish('o/r', A, write('one', A)), first);
    assert.equal(store.list().length, 1);
  });
});

describe('configured is not observed', () => {
  const entry = { unit: 'studioos', status: 'production' as const };
  const now = '2026-12-24T12:00:00Z';
  const seen = (host: string, reportedCommit: string | null, observedAt = '2026-12-24T11:59:00Z') => observation({ unit: 'studioos', host, reportedCommit, observedAt, source: `https://${host}/version` });

  it('abstains without an observation, whatever the configuration says', () => {
    const verdict = deploymentVerdict({ entry, commit: A, observations: [], now });
    assert.equal(verdict.state, 'unavailable');
    assert.match(verdict.reason, /not an observation/);
    assert.equal(deploymentVerdict({ entry: { unit: 'workspace-engine', status: 'disabled' }, commit: A, observations: [seen('one.example', A)], now }).state, 'unavailable');
  });

  it('tells apart matching, different, stale, contradictory and future sightings', () => {
    const state = (observations: ReturnType<typeof seen>[]) => deploymentVerdict({ entry, commit: A, observations, now }).state;
    assert.equal(state([seen('one.example', A), seen('two.example', A)]), 'matches-commit');
    assert.equal(state([seen('one.example', B)]), 'different-commit');
    assert.equal(state([seen('one.example', A, '2026-12-23T00:00:00Z')]), 'stale');
    assert.equal(state([seen('one.example', A), seen('two.example', B)]), 'contradictory');
    assert.equal(state([seen('one.example', A, '2026-12-25T00:00:00Z')]), 'unavailable');
    assert.equal(state([seen('one.example', B, '2026-12-24T11:30:00Z'), seen('one.example', A)]), 'matches-commit');
    assert.equal(state([seen('one.example', null)]), 'unavailable');
  });

  it('rejects an observation of a branch, a bad time or an unverifiable source', () => {
    assert.throws(() => seen('one.example', 'main'), { code: 'OBSERVATION_COMMIT_INVALID' });
    assert.throws(() => seen('one.example', A, 'yesterday'), { code: 'OBSERVATION_TIME_INVALID' });
    assert.throws(() => observation({ unit: 'u', host: 'h', reportedCommit: A, observedAt: now, source: 'http://h' }), { code: 'OBSERVATION_SOURCE_INVALID' });
  });
});
