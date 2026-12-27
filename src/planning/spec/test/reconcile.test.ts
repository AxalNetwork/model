import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { issueFacts, openWorkOn, plan, reconcileBacklog, type BacklogSnapshot, type FindingCode, type Reconciliation } from '../index.ts';
import { AS_OF, backlogOf, inputOf, openWorld, readCase, readTree, type IssueSeed, type PullSeed } from '../replay.ts';

const facts = { wasDeleted: (path: string) => path.startsWith('gone/') };
const run = (issues: IssueSeed[], pulls: PullSeed[] = [], more: Partial<BacklogSnapshot> = {}): Reconciliation => reconcileBacklog(backlogOf({ issues, pulls, claims: [] }, more), { asOf: AS_OF, facts });
const of = (result: Reconciliation, code: FindingCode) => result.findings.filter((item) => item.code === code).map((item) => [...item.issues, ...item.pulls.map((number) => -number)]);
const waits = (number: number, dependsOn: number[], extra: Partial<IssueSeed> = {}): IssueSeed => ({ number, title: `Work item ${number}`, facts: { dependsOn }, ...extra });

test('dependencies are followed through open work, and only finished work unblocks', () => {
  const result = run([waits(1, []), waits(2, [1]), waits(3, [2]), waits(4, [9]), waits(5, [6]), waits(6, [], { state: 'closed', reason: 'not_planned' }), waits(7, [8]), waits(8, [], { state: 'closed', reason: 'completed' }), waits(10, [], { facts: null })]);
  const state = Object.fromEntries(result.dependencies.map((node) => [node.issue, node.state]));
  assert.deepEqual(state, { 1: 'ready', 2: 'waiting', 3: 'waiting', 4: 'unknown', 5: 'waiting', 7: 'ready', 10: 'unknown' });
  assert.deepEqual(result.dependencies[0], { issue: 1, state: 'ready', dependsOn: [], unblocks: [2, 3] });
  assert.deepEqual(result.dependencies.find((node) => node.issue === 3)!.dependsOn, [{ issue: 1, state: 'open', via: 2 }, { issue: 2, state: 'open', via: null }]);
  assert.deepEqual([of(result, 'dependency-unknown'), of(result, 'dependency-declined'), of(result, 'body-unread')], [[[4]], [[5, 6]], [[10]]]);
});
test('a circle is named once, and what waits on it is not called part of it', () => {
  const result = run([waits(1, [2]), waits(2, [3]), waits(3, [1]), waits(4, [1]), waits(5, [5])]);
  assert.deepEqual(of(result, 'dependency-cycle'), [[1, 2, 3], [5]]);
  assert.deepEqual(result.dependencies.map((node) => [node.issue, node.state]), [[4, 'waiting'], [1, 'cycle'], [2, 'cycle'], [3, 'cycle'], [5, 'cycle']]);
});
test('likely duplicates are told from parts, linked work and common words', () => {
  const path = 'cloudflare-worker/src/services/deals.ts';
  const result = run([
    { number: 1, title: 'Show honest empty states on the investor portfolio' }, { number: 2, title: 'Investor portfolio shows dishonest empty states' },
    { number: 3, title: 'Session timeouts part 1' }, { number: 4, title: 'Session timeouts part 2' },
    { number: 5, title: 'Export deal labels', owned: [path] }, { number: 6, title: 'Rename deal labels', owned: [path] },
    { number: 7, title: 'Partner delivery hours rejected twice', facts: { supersededBy: 8 } }, { number: 8, title: 'Partner delivery hours rejected twice again' },
    { number: 11, title: 'One thing', facts: { plan: { key: 'k', body: 'a' } } }, { number: 12, title: 'Another matter', facts: { plan: { key: 'k', body: 'b' } } },
  ]);
  assert.deepEqual(of(result, 'duplicate'), [[1, 2], [5, 6], [11, 12]]);
  assert.deepEqual(result.findings.filter((item) => item.code === 'duplicate').map((item) => item.certainty), ['likely', 'likely', 'recorded']);
  assert.deepEqual([of(result, 'superseded-still-open'), of(result, 'same-file')], [[[7, 8]], [[5, 6]]]);
});
test('issues, pull requests and claims that contradict each other are found', () => {
  const seed = backlogOf({
    issues: [{ number: 1, title: 'Alpha' }, { number: 2, title: 'Beta', state: 'closed', reason: 'completed', facts: { dependsOn: [1] } }, { number: 3, title: 'Gamma', reason: 'reopened', facts: { partOf: 2 } }, { number: 4, title: 'Delta', owned: ['gone/a.ts'] }, { number: 5, title: 'Epsilon', facts: { supersededBy: 6 } }, { number: 6, title: 'Zeta', facts: { supersededBy: 5 } }],
    pulls: [{ number: 20, title: 'First', state: 'closed', closes: [1, 3] }, { number: 21, title: 'Second', closes: [2] }, { number: 22, title: 'Third', closes: [4] }, { number: 23, title: 'Fourth', closes: [4, 99], files: null }],
    claims: [{ issue: 2, state: 'held', slot: 'S1', at: AS_OF, ttlHours: 8, expired: false }, { issue: 1, state: 'held', slot: 'S1', at: AS_OF, ttlHours: 8, expired: true }, { issue: 98, state: 'held', slot: 'S1', at: AS_OF, ttlHours: 8, expired: false }, { issue: 4, state: 'unknown', reason: 'x' }],
  });
  Object.assign(seed.pulls[0]!.record, { merged: true, mergedAt: '2026-01-01T00:00:00.000Z' });
  const result = reconcileBacklog(seed, { asOf: AS_OF, facts });
  const want: [FindingCode, number[][]][] = [
    ['merged-but-open', [[1, -20]]], ['closed-with-open-pull', [[2, -21]]], ['several-pulls', [[4, -22, -23]]], ['closes-unknown-issue', [[-23]]], ['closed-before-its-dependency', [[2, 1]]], ['reopened', [[3]]], ['parent-closed', [[3, 2]]],
    ['files-gone', [[4]]], ['superseded-in-a-circle', [[5, 6]]], ['superseded-still-open', []], ['claim-on-closed', [[2]]], ['claim-expired', [[1]]], ['claim-unknown-issue', [[98]]], ['claim-unread', [[4]]], ['files-unread', [[-23]]],
  ];
  for (const [code, found] of want) assert.deepEqual(of(result, code), found, code);
  assert.equal(result.completeness, 'partial');
  assert.ok(result.findings.find((item) => item.code === 'merged-but-open')!.evidence.every((item) => item.digest.startsWith('sha256:') && item.sourceUrl.startsWith('https://github.com/')));
});
test('a partial or stale read is never a clean backlog', () => {
  assert.deepEqual([run([waits(1, [])]).completeness, run([waits(1, [])]).gaps], ['complete', []]);
  assert.deepEqual(run([waits(1, [])], [], { coverage: { complete: false, gaps: [{ resource: 'issues', code: 'rate-limited', detail: '' }] }, claimsComplete: false }).gaps, ['claims: not all read', 'issues: rate-limited']);
  assert.deepEqual(reconcileBacklog(backlogOf({ issues: [], pulls: [], claims: [] }), { asOf: '2026-02-02T00:00:00.000Z' }).gaps, ['repository: deleted files were not checked', 'the snapshot is stale or from the future']);
  const path = 'src/a.ts';
  assert.deepEqual(openWorkOn(backlogOf({ issues: [{ number: 1, title: 'a', owned: ['src/'] }], pulls: [{ number: 2, title: 'b', files: [path] }], claims: [] }), [path]), [{ kind: 'issue', number: 1, path }, { kind: 'pull', number: 2, path }]);
  assert.equal(openWorkOn(backlogOf({ issues: [{ number: 1, title: 'a', facts: null }], pulls: [], claims: [] }), [path]), null);
});
test('hostile titles are not repeated, the answer does not depend on order, and nothing here can write', () => {
  const secret = 'Leaked token ghp_' + 'a'.repeat(36);
  const list: IssueSeed[] = [{ number: 1, title: `${secret} investor portfolio` }, { number: 2, title: `${secret} investor portfolio` }, waits(3, [1])];
  const result = run(list);
  assert.equal(of(result, 'duplicate').length, 1);
  assert.ok(!JSON.stringify(result).includes('a'.repeat(36)));
  assert.equal(run([...list].reverse()).digest, result.digest);
  assert.deepEqual([result.remoteMutation, result.requiresHumanReview], ['disabled', true]);
  const folder = new URL('../', import.meta.url);
  for (const name of readdirSync(folder).filter((file) => file.endsWith('.ts'))) assert.doesNotMatch(readFileSync(new URL(name, folder), 'utf8'), /\bfetch\(|node:https?|child_process|method: '(?:POST|PATCH|PUT|DELETE)'/, name);
});
test('two thousand records are read quickly', (t) => {
  const names = ['investor', 'founder', 'partner', 'advisor', 'deal', 'room', 'session', 'export', 'label', 'cap', 'table', 'vote', 'memo', 'score', 'queue', 'billing'];
  const issues = Array.from({ length: 1_500 }, (_, at): IssueSeed => ({ number: at + 1, title: `${names[at % 16]} ${names[(at * 7) % 16]} ${names[(at * 3 + 5) % 16]} case ${at}`, owned: [`src/m${at % 300}/file${at}.ts`], facts: { dependsOn: at > 10 ? [at - 9] : [] } }));
  const backlog = backlogOf({ issues, pulls: Array.from({ length: 500 }, (_, at) => ({ number: 2_000 + at, title: `Change ${at}`, closes: [at + 1] })), claims: [] });
  const start = performance.now();
  const result = reconcileBacklog(backlog, { asOf: AS_OF, facts });
  const took = performance.now() - start;
  t.diagnostic(`${took.toFixed(0)} ms, ${result.pairs.compared} pairs, ${result.findings.length} findings`);
  assert.ok(took < 5_000);
});

test('a plan follows its dependencies, and says what the workflow map could not show', async () => {
  const world = await openWorld(readTree(), { guards: () => ({ established: true, guards: [], gaps: ['the workflow uses rows of a venture, and no check of membership or ownership was found'] }) });
  try {
    const item = readCase('feature');
    const request = { ...item.request, body: `${item.request.body}\n\n\`GET /api/deals/:id\` must show it too.\n\nDepends on #900.` };
    const result = plan(inputOf(world, { ...item, request, issues: [...item.issues, { number: 900, title: 'First thing', facts: { dependsOn: [901] } }, { number: 901, title: 'Never done', state: 'closed', reason: 'not_planned' }] }));
    assert.deepEqual(result.specification.dependencies.filter((entry) => entry.issue >= 900), [{ issue: 900, state: 'open', via: null }, { issue: 901, state: 'declined', via: 900 }]);
    assert.ok(result.specification.unknowns.includes('#901 was closed without being done, and #900 waits for it.'));
    assert.ok(result.specification.unknowns.some((text) => /no check of membership or ownership/.test(text)));
  } finally { world.close(); }
});

test('dependencies are read in the ways people write them, and words without a number are not "ready"', () => {
  const read = (body: string): [number[], boolean] => { const facts = issueFacts(body); return [facts.dependsOn, facts.dependsUnclear === true]; };
  assert.deepEqual(read('**Own** src/a/ in Some/repo. **Depends on** #2, #4. Use fixtures.'), [[2, 4], false]);
  assert.deepEqual(read('**Dependencies** — #8, #10 and #14. Hand off to #19 only after review.'), [[8, 10, 14], false]);
  assert.deepEqual(read('### Dependencies\nBlocked by: [#3](https://example.invalid/3)'), [[3], false]);
  assert.deepEqual(read('### Scope and dependencies\nNo preceding model issue. Start now.'), [[], false]);
  assert.deepEqual(read('**Blocked by:** a qualified local model (#6, #11)'), [[], true]);
  assert.deepEqual(read('Child of #11. Depends on the interfaces of #5 and #14.'), [[], true]);
  assert.deepEqual(read('### Dependencies and delivery\nFollow the child dependencies.'), [[], true]);
  assert.deepEqual(read('It must not depend on the network. A cycle in the dependencies is an error.'), [[], false]);
  assert.deepEqual(read('> Depends on #9'), [[], false]);
  assert.equal(issueFacts('Child of #11 and #28.').partOf, 11);
  assert.deepEqual(issueFacts('**Own** src/a/ and fixtures/b/ in Some/repo. See src/c/.').ownedPaths, ['fixtures/b/', 'src/a/']);
});

test('an issue that names its dependency only in words is unknown, and so is one that waits for it', () => {
  const result = run([{ number: 1, title: 'Alpha', facts: { dependsUnclear: true } }, waits(2, [1]), waits(3, [])]);
  const states = Object.fromEntries(result.dependencies.map((node) => [node.issue, node.state]));
  assert.deepEqual(states, { 1: 'unknown', 2: 'waiting', 3: 'ready' });
  assert.deepEqual(result.findings.filter((item) => item.code === 'dependency-in-words').map((item) => item.issues), [[1]]);
});
