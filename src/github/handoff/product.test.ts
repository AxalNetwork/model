/** The product state from the reader of #10. GitHub is synthetic. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { AxalError } from '#shared';
import { FakeGitHub, rawCheck, rawIssue, rawPull, REPO, reply, rule, sha } from '../read/test/fake.ts';
import { assertAdmissible, EvidenceProductReader, requiredChecks, rulesDigestOf, type ProductFacts } from './index.ts';
import { HandoffWorld, CONFIG } from './testing.ts';

const ISSUE = 128, MAIN = sha(1), BRANCH = 'work/s01/128-status', config = { ...CONFIG, repository: REPO };
const SETTINGS = [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }];

/** A product with a green main, one open issue and no pull request. */
function product(edit: (hub: FakeGitHub) => void = () => {}) {
  const hub = new FakeGitHub();
  hub.issues = [rawIssue(ISSUE, 1)];
  hub.rules.set('main', [...SETTINGS, rule(['CI', 15368])]);
  hub.checks.set(MAIN, [rawCheck(5, 'CI', MAIN, 'success')]);
  edit(hub);
  const { github, store, clock } = hub.setup();
  const facts: ProductFacts = { observedAt: '2026-01-02T00:00:00.000Z', main: { branch: 'main', sha: MAIN }, claim: null, redMain: null };
  const answers: ProductFacts[] = [];
  const reader = new EvidenceProductReader({ github, store, clock, facts: async () => answers.shift() ?? facts });
  return { hub, clock, facts, answers, reader, state: () => reader.read(REPO, ISSUE) };
}
async function outcome(p: ReturnType<typeof product>): Promise<string> {
  const state = await p.state();
  const packet = { ...(await packetOf()), base: { branch: 'main', sha: MAIN }, issue: ISSUE, branch: BRANCH, rulesDigest: rulesDigestOf(state.rules) };
  try { assertAdmissible(packet as never, state, config, p.clock); return 'OK'; } catch (e) { if (e instanceof AxalError) return e.code; throw e; }
}
const packetOf = async () => { const w = new HandoffWorld(); const answer = await w.prepare(); assert.ok(answer.ok); return answer.bundle.packet; };

test('a readable product with a green base and no other work lets a packet through', async () => {
  const p = product();
  const state = await p.state();
  assert.deepEqual([state.complete, state.main.sha, state.issue, state.claim, state.pulls], [true, MAIN, { number: ISSUE, state: 'open' }, null, []]);
  assert.deepEqual(state.rules, { branch: 'main', requiredChecks: [{ context: 'CI', appId: 15368 }], requiresPullRequest: true, requiredApprovals: 1, requiresMergeQueue: false, strictUpToDate: false });
  assert.equal(await outcome(p), 'OK');
  assert.ok(p.hub.requests.every((r) => r.method === 'GET'));
  await assert.rejects(p.reader.read('somebody/else', ISSUE), { code: 'STATE_UNAVAILABLE' });
});

test('whatever could not be read stops the handoff', async () => {
  const lost = (part: string) => product((hub) => { hub.before = (url) => (url.pathname.includes(part) ? reply({}, 403) : null); });
  for (const part of ['/issues', '/pulls', '/rules/', '/check-runs', '/status']) assert.equal(await outcome(lost(part)), 'STATE_UNAVAILABLE', part);
  assert.equal(await outcome(product((hub) => { hub.rules.set('main', [...SETTINGS, rule(['CI', 15368]), { type: 'workflows' }]); })), 'STATE_UNAVAILABLE', 'a rule nobody evaluates');
  assert.equal(await outcome(product((hub) => { hub.issues = []; })), 'STATE_UNAVAILABLE', 'an unknown issue');

  const facts = (over: Partial<ProductFacts>) => { const p = product(); p.answers.push(p.facts, { ...p.facts, ...over }); return outcome(p); };
  assert.equal(await facts({ main: { branch: 'main', sha: sha(2) } }), 'STATE_UNAVAILABLE', 'main moved while we read');
  assert.equal(await facts({ claim: { issue: ISSUE, state: 'unknown', reason: 'unreadable' } }), 'STATE_UNAVAILABLE');
  assert.equal(await facts({ claim: { issue: 5, state: 'held', slot: 'S01', at: '2026-01-01T00:00:00.000Z', ttlHours: 1, expired: false } }), 'STATE_UNAVAILABLE', 'the claim of another issue');
  assert.equal(await facts({ redMain: 'unknown' }), 'STATE_UNAVAILABLE');
  assert.equal(await facts({ observedAt: '2026-01-01T00:00:00.000Z' }), 'STATE_STALE');
});

test('other work, claims and the state of main are seen', async () => {
  const pull = (over: Record<string, unknown>) => product((hub) => { hub.pulls = [rawPull(7, 2, over)]; });
  assert.equal(await outcome(pull({ body: `Closes #${ISSUE}` })), 'EXISTING_WORK');
  assert.equal(await outcome(pull({ head: { sha: sha(7), ref: BRANCH } })), 'EXISTING_WORK');
  assert.equal(await outcome(pull({})), 'OK', 'unrelated work does not block');
  assert.equal(await outcome(product((hub) => { hub.issues = [rawIssue(ISSUE, 1, { state: 'closed' })]; })), 'ISSUE_NOT_OPEN');

  const facts = (over: Partial<ProductFacts>) => { const p = product(); Object.assign(p.facts, over); return outcome(p); };
  assert.equal(await facts({ claim: { issue: ISSUE, state: 'held', slot: 'S07', at: '2026-01-01T00:00:00.000Z', ttlHours: 1, expired: true } }), 'CLAIMED_ELSEWHERE', 'an expired claim is still held');
  assert.equal(await facts({ redMain: { repairPull: null } }), 'MAIN_RED');
  assert.equal(await facts({ main: { branch: 'main', sha: sha(2) } }), 'MAIN_MOVED');
});

test('a required check counts only from its app and on the base commit', async () => {
  const checks = (...list: ReturnType<typeof rawCheck>[]) => product((hub) => { hub.checks.set(MAIN, list); });
  assert.equal(await outcome(checks(rawCheck(5, 'CI', MAIN, 'success', { app: { id: 99 } }))), 'CHECK_WRONG_APP');
  assert.equal(await outcome(checks()), 'CHECK_MISSING');
  assert.equal(await outcome(checks(rawCheck(5, 'CI', MAIN, null))), 'CHECK_PENDING');
  assert.equal(await outcome(checks(rawCheck(5, 'CI', MAIN, 'success'), rawCheck(6, 'CI', MAIN, 'failure'))), 'CHECK_FAILED');
  assert.equal(await outcome(checks(rawCheck(5, 'CI', MAIN, 'skipped'))), 'CHECK_SKIPPED');
  assert.equal(await outcome(checks(rawCheck(5, 'CI', sha(2), 'success'))), 'STATE_UNAVAILABLE', 'a check of another commit');
  const [state] = requiredChecks((await product().state()).rules, (await product().state()).checks, sha(2), null);
  assert.equal(state?.state, 'missing');
});
