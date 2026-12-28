/** The comparison of saved GitHub answers with the rules this repository wants (#90). The answers here are synthetic. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ManualClock } from '#shared';
import { checkNames, comparePolicy, main, readEvidence, sanitize, type Report } from '../../scripts/check-main-policy.ts';

const file = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const WORKFLOW = file('.github/workflows/ci.yml');
const [N22, N24] = ['Check (Node 22.24.0)', 'Check (Node 24.24.0)'], NAMES = [N22, N24];
const NOW = '2026-12-27T19:00:00.000Z', clock = new ManualClock(NOW), SHA = 'a'.repeat(40);
const API = 'https://api.github.com/repos/AxalNetwork/model';

type J = Record<string, unknown>;
const answer = (status: number, body: unknown, date = 'Sun, 27 Dec 2026 18:00:00 GMT'): string => `HTTP/1.1 ${status} X\r\nAuthorization: token private-value\r\nDate: ${date}\r\n\r\n${JSON.stringify(body)}`;
const branch = (over: J = {}): J => ({ name: 'main', protected: false, commit: { author: { login: 'somebody-private' } }, _links: { self: `${API}/branches/main` }, protection: { required_status_checks: { checks: [] } }, ...over });
const run = (over: J = {}): J => ({ id: 7, head_branch: 'main', head_sha: SHA, path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success', check_suite_id: 9, repository: { full_name: 'AxalNetwork/model' }, actor: { login: 'somebody-private' }, ...over });
const reported = (names: string[] = NAMES, app: J = { id: 15368, slug: 'github-actions' }, suite = 9): J => ({ check_runs: names.map((name) => ({ name, head_sha: SHA, app, check_suite: { id: suite } })) });
const OFF = answer(404, { message: 'Branch not protected' });
const base = (over: Record<string, string | null> = {}): Map<string, string> => new Map(Object.entries({
  branch: answer(200, branch()), protection: OFF, rules: answer(200, []), run: answer(200, run()), checks: answer(200, reported()), ...over,
}).filter((x): x is [string, string] => x[1] !== null));

type Ruleset = { rules: { type: string; parameters?: J }[]; bypass_actors: unknown[]; enforcement: string };
const candidate = (name: string): Ruleset => JSON.parse(file(`fixtures/main-policy/${name}.json`)) as Ruleset;
const FULL = candidate('ruleset-2-with-reviewer');
/** How GitHub would answer when this ruleset applies to the branch. */
const applied = (r: Ruleset, id = 5): Record<string, string> => ({
  branch: answer(200, branch({ protected: true })),
  rules: answer(200, r.rules.map((rule) => ({ ...rule, ruleset_id: id, ruleset_source: 'AxalNetwork/model', ruleset_source_type: 'Repository' }))),
  [`ruleset-${id}`]: answer(200, { id, enforcement: r.enforcement, bypass_actors: r.bypass_actors }),
});
const without = (type: string): Ruleset => ({ ...FULL, rules: FULL.rules.filter((r) => r.type !== type) });
const withRule = (type: string, parameters: J): Ruleset => ({ ...FULL, rules: FULL.rules.map((r) => (r.type === type ? { type, parameters: { ...r.parameters, ...parameters } } : r)) });
const checks = (...list: [string, number | undefined][]): J => ({ required_status_checks: list.map(([context, integration_id]) => ({ context, integration_id })) });
const compare = (answers: Map<string, string>, workflow = WORKFLOW): Report => comparePolicy(sanitize(answers), workflow, clock);
const failing = (r: Report): string[] => r.findings.filter((f) => f.verdict !== 'verified').map((f) => `${f.rule} ${f.verdict} ${f.code}`);
const classic = (over: J = {}): J => ({
  enforce_admins: { enabled: true }, allow_deletions: { enabled: false }, allow_force_pushes: { enabled: false },
  required_pull_request_reviews: { required_approving_review_count: 1, dismiss_stale_reviews: true, require_last_push_approval: true },
  required_status_checks: { checks: NAMES.map((context) => ({ context, app_id: 15368 })) }, ...over,
});
const protectedBy = (body: J): Map<string, string> => base({ branch: answer(200, branch({ protected: true })), protection: answer(200, body) });

test('the state of 27 December 2026: green builds, and nothing is enforced', () => {
  const r = comparePolicy(readEvidence(JSON.parse(file('fixtures/main-policy/2026-12-27.json'))), WORKFLOW, clock);
  assert.equal(r.verdict, 'missing');
  assert.deepEqual(r.findings.filter((f) => f.verdict === 'verified').map((f) => f.rule), ['check_names'], 'a passing run proves the names and no rule');
  assert.deepEqual(compare(base()).findings, r.findings.map((f) => ({ ...f, detail: f.detail.replace(/run \d+/, 'run 7') })));
});

test('the candidate with a reviewer covers everything, as a ruleset or as branch protection', () => {
  for (const answers of [base(applied(FULL)), protectedBy(classic())]) { const r = compare(answers); assert.deepEqual([r.verdict, failing(r)], ['verified', []]); }
});

test('the candidate for one person leaves exactly the approvals open', () => {
  const r = compare(base(applied(candidate('ruleset-1-no-second-person'))));
  assert.deepEqual([r.verdict, failing(r)], ['missing', ['approval', 'stale_approval', 'last_push_approval'].map((x) => `${x} missing NOT_REQUIRED`)]);
});

test('taking away any single rule changes the verdict', () => {
  const cases: [Ruleset, string[]][] = [
    [without('pull_request'), ['pull_request', 'approval', 'stale_approval', 'last_push_approval']],
    [withRule('pull_request', { dismiss_stale_reviews_on_push: false }), ['stale_approval']],
    [withRule('pull_request', { require_last_push_approval: false }), ['last_push_approval']],
    [withRule('required_status_checks', checks([N24, 15368])), [`check: ${N22}`]],
    [withRule('required_status_checks', checks([N22, 15368])), [`check: ${N24}`]],
    [without('deletion'), ['no_deletion']],
    [without('non_fast_forward'), ['no_force_push']],
  ];
  for (const [ruleset, rules] of cases) { const r = compare(base(applied(ruleset))); assert.deepEqual([r.verdict, failing(r)], ['missing', rules.map((x) => `${x} missing NOT_REQUIRED`)]); }
});

test('a check that any app may report is not enough', () => {
  const r = compare(base(applied(withRule('required_status_checks', checks([N22, undefined], [N24, 15368])))));
  assert.deepEqual(failing(r), [`check: ${N22} missing APP_NOT_BOUND`]);
  assert.deepEqual(failing(compare(protectedBy(classic({ required_status_checks: { checks: [{ context: N22, app_id: -1 }, { context: N24, app_id: 15368 }] } })))), [`check: ${N22} missing APP_NOT_BOUND`]);
});

test('a rule that somebody may ignore is not enforced, and an unknown bypass stays unknown', () => {
  const codes = (answers: Map<string, string>): string[] => [...new Set(failing(compare(answers)).map((f) => f.split(' ').slice(-2).join(' ')))];
  assert.deepEqual(codes(base(applied({ ...FULL, bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }] }))), ['missing BYPASS_ALLOWED']);
  assert.deepEqual(codes(protectedBy(classic({ enforce_admins: { enabled: false } }))), ['missing BYPASS_ALLOWED']);
  assert.deepEqual(codes(base({ ...applied(FULL), 'ruleset-5': answer(200, { id: 5, enforcement: 'active' }) })), ['unreadable BYPASS_UNKNOWN']);
  assert.deepEqual(codes(base({ ...applied(FULL), 'ruleset-5': answer(404, { message: 'Not Found' }) })), ['unreadable BYPASS_UNKNOWN']);
});

test('what could not be read is unknown, never missing and never enforced', () => {
  const unread = [answer(403, { message: 'Resource not accessible' }), answer(404, { message: 'Not Found' }), null];
  for (const protection of unread) {
    const r = compare(base({ protection }));
    assert.deepEqual([r.verdict, new Set(failing(r).map((f) => f.split(' ').at(-1)))], ['unreadable', new Set(['SOURCE_UNREADABLE'])]);
    assert.equal(compare(base({ ...applied(FULL), protection })).verdict, 'verified', 'a ruleset that covers everything needs no second source');
  }
  assert.equal(compare(base({ rules: answer(403, {}) })).verdict, 'unreadable');
  const page = Array.from({ length: 100 }, () => ({ type: 'creation', ruleset_id: 1 }));
  assert.deepEqual(sanitize(base({ rules: answer(200, page) })).unreadable, ['rulesets'], 'a full page may hide more rules');
});

test('rules of several sources add up, also inherited ones', () => {
  const org = applied({ ...FULL, rules: FULL.rules.filter((r) => r.type !== 'required_status_checks') }, 77), own = applied({ ...FULL, rules: FULL.rules.filter((r) => r.type === 'required_status_checks') }, 5);
  const rules = [org['rules']!, own['rules']!].flatMap((x) => JSON.parse(x.split('\r\n\r\n')[1]!) as unknown[]);
  assert.equal(compare(base({ ...org, ...own, rules: answer(200, rules) })).verdict, 'verified');
});

test('evidence and rules that contradict each other are conflicting', () => {
  const says = (answers: Map<string, string>, workflow?: string): string[] => { const r = compare(answers, workflow); assert.equal(r.verdict, 'conflicting'); return failing(r).filter((f) => f.includes('conflicting')); };
  // The Node version in the workflow goes up, and the rule still waits for the old name.
  const renamed = WORKFLOW.replace("'22.24.0'", "'22.25.0'");
  assert.deepEqual(says(base(applied(FULL)), renamed), ['check_names conflicting CHECK_RENAMED', `check: ${N22} conflicting CHECK_NEVER_REPORTED`]);
  assert.deepEqual(says(base({ ...applied(FULL), checks: answer(200, reported(NAMES, { id: 999, slug: 'other-app' })) })), ['check_names conflicting CHECK_RENAMED']);
  assert.deepEqual(says(base({ ...applied(FULL), checks: answer(200, reported(NAMES, undefined, 10)) })), ['check_names conflicting CHECK_RENAMED'], 'checks of another run do not count');
  assert.deepEqual(says(base(applied(withRule('required_status_checks', checks([N22, 15368], [N22, 999], [N24, 15368]))))), [`check: ${N22} conflicting TWO_APPS`]);
  assert.deepEqual(says(base(applied({ ...FULL, rules: [...FULL.rules, { type: 'merge_queue' }] }))), ['merge_queue conflicting QUEUE_WITHOUT_CHECKS']);
  assert.deepEqual(says(base({ branch: answer(200, branch({ protected: true })) })), ['evidence conflicting ANSWERS_DISAGREE']);
  assert.deepEqual(says(base({ protection: answer(200, classic()) })), ['evidence conflicting ANSWERS_DISAGREE']);
  assert.deepEqual(says(base(applied({ ...FULL, enforcement: 'disabled' }))).at(-1), 'evidence conflicting RULESET_NOT_ACTIVE');
});

test('a run of another branch, another workflow or one still running says nothing about the names', () => {
  for (const over of [{ head_branch: 'feature' }, { path: '.github/workflows/other.yml' }, { status: 'in_progress' }]) assert.deepEqual(failing(compare(base({ ...applied(FULL), run: answer(200, run(over)) }))), ['check_names unreadable RUN_NOT_USABLE']);
  assert.deepEqual(failing(compare(base({ ...applied(FULL), run: answer(200, run({ repository: { full_name: 'AxalNetwork/StudioOS' } })) }))), ['check_names unreadable RUN_UNREADABLE']);
});

test('old evidence is stale, future evidence and another target are refused', () => {
  const e = sanitize(base(applied(FULL))), at = (time: string): Report => comparePolicy(e, WORKFLOW, new ManualClock(time));
  assert.equal(at('2026-12-28T18:00:00.000Z').verdict, 'verified');
  assert.equal(at('2026-12-28T18:00:00.001Z').verdict, 'stale');
  assert.throws(() => at('2026-12-27T17:00:00.000Z'), { code: 'EVIDENCE_INVALID' });
  assert.equal(sanitize(base({ rules: answer(200, [], 'Sun, 27 Dec 2026 09:00:00 GMT') })).capturedAt, '2026-12-27T09:00:00.000Z', 'the oldest answer counts');
  for (const self of [`${API}/branches/other`, 'https://api.github.com/repos/AxalNetwork/StudioOS/branches/main']) assert.throws(() => sanitize(base({ branch: answer(200, branch({ _links: { self } })) })), { code: 'WRONG_TARGET' });
  assert.throws(() => sanitize(base({ branch: null })), { code: 'ANSWER_INVALID' });
  assert.throws(() => sanitize(base({ rules: '[]' })), { code: 'ANSWER_INVALID' });
});

test('evidence holds no name, header or token, and extra fields are refused', () => {
  const org = applied({ ...FULL, bypass_actors: [{ actor_id: 4242, actor_type: 'Team', bypass_mode: 'always' }] });
  const e = sanitize(base(org)), said = JSON.stringify([e, comparePolicy(e, WORKFLOW, clock)]);
  for (const secret of ['private-value', 'somebody-private', '4242', 'Authorization']) assert.equal(said.includes(secret), false, secret);
  assert.throws(() => readEvidence({ ...e, token: 'x' }), { code: 'EVIDENCE_INVALID' });
  assert.throws(() => readEvidence({ ...e, sources: [{ ...e.sources[0], bypassNames: ['x'] }] }), { code: 'EVIDENCE_INVALID' });
});

test('a workflow in a form that cannot be read safely is an error', () => {
  assert.deepEqual(checkNames(WORKFLOW), { names: NAMES, mergeQueue: false });
  const refused = [
    WORKFLOW.replace('  pull_request:\n', "  pull_request:\n    paths: ['src/**']\n"), WORKFLOW.replace('  pull_request:\n', ''),
    WORKFLOW.replace("        node: ['22.24.0', '24.24.0']", "        node: ['22.24.0', '24.24.0']\n        exclude: []"), WORKFLOW.replace('matrix.node }})', 'env.NODE }})'), 'name: CI',
  ];
  for (const w of refused) { assert.notEqual(w, WORKFLOW); assert.throws(() => checkNames(w), { code: 'WORKFLOW_UNREADABLE' }); }
  assert.deepEqual(checkNames(`${WORKFLOW}  lint:\n    runs-on: x\n`).names, [...NAMES, 'lint']);
});

test('the command reads files, writes only to its output, and gives the same report twice', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-policy-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  for (const [name, raw] of base(applied(FULL))) writeFileSync(join(dir, `${name}.txt`), raw);
  const out = (...args: string[]): { exit: number; text: string } => { const lines: string[] = []; const exit = main(args, clock, (l) => { lines.push(l); }); return { exit, text: lines.join('\n') }; };
  const evidence = join(dir, 'evidence.json');
  writeFileSync(evidence, out('sanitize', '--from', dir).text);
  const first = out('compare', '--evidence', evidence);
  assert.equal(first.exit, 0);
  assert.deepEqual(out('compare', '--evidence', evidence), first);
  writeFileSync(join(dir, 'protection.txt'), answer(200, classic({ enforce_admins: { enabled: false } })));
  rmSync(join(dir, 'rules.txt'));
  writeFileSync(evidence, out('sanitize', '--from', dir).text);
  assert.equal(out('compare', '--evidence', evidence).exit, 1);
  assert.throws(() => out('compare'), { code: 'USAGE' });
  assert.throws(() => out('compare', '--evidence', dir), { code: 'EVIDENCE_INVALID' });
  // It holds no way to ask or change GitHub.
  assert.doesNotMatch(file('scripts/check-main-policy.ts'), /child_process|fetch\(|node:https?|writeFile|process\.env/);
});
