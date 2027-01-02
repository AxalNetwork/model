import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { ReadOnlyGit } from '../../../mirror/index.ts';
import { auditStudioContracts, compareStudioContracts, financialReadContract, financialResult, previewCompatibility } from '../index.ts';

const raw = JSON.parse(readFileSync(new URL('../../../../fixtures/workflows/contracts/stripe-invoice-preview.json', import.meta.url), 'utf8'));
const CURRENT = "CREATE TABLE financial_models (project_id INTEGER PRIMARY KEY, assumptions_json TEXT NOT NULL DEFAULT '{}', computed_json TEXT)";
const LEGACY = "CREATE TABLE financial_models (project_id INTEGER PRIMARY KEY, inputs_json TEXT NOT NULL DEFAULT '{}', computed_json TEXT)";
const OLD_SELECT = 'SELECT inputs_json, computed_json FROM financial_models WHERE project_id = ?';
const NEW_SELECT = 'SELECT assumptions_json, computed_json FROM financial_models WHERE project_id = ?';

test('a missing projection invalidates the whole row on the declared schema only', () => {
  for (const [ddl, query, failed] of [[CURRENT, OLD_SELECT, true], [LEGACY, OLD_SELECT, false], [CURRENT, NEW_SELECT, false]] as const) {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(ddl);
      const put = db.prepare('INSERT INTO financial_models (project_id, computed_json) VALUES (?, ?)');
      put.run(1, '{"runway_months":12}');
      put.run(2, '{"runway_months":0}');
      put.run(3, '{bad');
      put.run(4, '{}');
      const compiled = financialReadContract(ddl, query);
      assert.equal(compiled.wholeRowUnavailable, failed);
      if (failed) {
        assert.deepEqual(compiled.missingColumns, ['inputs_json']);
        assert.throws(() => db.prepare(query).get(1), /no such column: inputs_json/);
        assert.deepEqual(financialResult({ state: 'query-error' }), { state: 'query-error' });
      } else {
        const projected = db.prepare(query);
        const run = (id: number) => {
          const value = projected.get(id);
          return financialResult(value ? { state: 'row', computed: value['computed_json'] } : { state: 'no-row' });
        };
        assert.deepEqual([1, 2, 3, 4, 5].map(run), [
          { state: 'computed', runwayMonths: 12 }, { state: 'computed', runwayMonths: 0 }, { state: 'malformed-output' },
          { state: 'missing-field' }, { state: 'no-row' },
        ]);
      }
    } finally { db.close(); }
  }
  assert.equal(financialReadContract(CURRENT, 'SELECT {projection} FROM financial_models').state, 'unknown');
  assert.deepEqual(financialReadContract("CREATE TABLE financial_models (project_id INTEGER, inputs_json TEXT)", OLD_SELECT).missingColumns, ['computed_json']);
  assert.equal(financialReadContract(CURRENT + '; ALTER TABLE financial_models RENAME COLUMN assumptions_json TO inputs_json;', OLD_SELECT).state, 'row-possible');
  assert.equal(financialReadContract(CURRENT + '; CREATE TABLE unrelated (id INTEGER);', OLD_SELECT).state, 'query-error');
});

test('only reviewed exact provider versions can settle an invoice preview contract', () => {
  const old = { method: 'GET', path: '/invoices/upcoming' };
  const modern = '2026-04-22.dahlia';
  assert.equal(previewCompatibility(raw, { ...old, version: modern }), 'incompatible');
  assert.equal(previewCompatibility(raw, { ...old, version: '2024-06-20' }), 'accepted-contract');
  assert.equal(previewCompatibility(raw, { ...old, version: '2026-04-23.dahlia' }), 'unknown');
  assert.equal(previewCompatibility(raw, { ...old, version: null }), 'unknown');
  assert.equal(previewCompatibility(raw, { method: 'POST', path: '/invoices/create_preview', version: modern }), 'accepted-contract');
  assert.equal(previewCompatibility(raw, { method: 'GET', path: '/invoices/create_preview', version: modern }), 'incompatible');
  assert.equal(previewCompatibility(raw, { ...old, path: null, version: modern }), 'unknown');
  assert.equal(previewCompatibility(raw, { ...old, path: '/customers', version: modern }), 'out-of-scope');
  assert.throws(() => previewCompatibility({ ...raw, legacyVersions: [modern] }, { ...old, version: modern }), { code: 'EXTERNAL_CONTRACT_METADATA' });
});

test('two source pins retire only a proven preview replacement and leave dynamic methods open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-product-contracts-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } }).trim();
  const writer = 'cloudflare-worker/src/routes/financials.ts', deck = 'cloudflare-worker/src/services/decks/axalSpinoutDemoDay.ts';
  const billing = 'cloudflare-worker/src/routes/billing.ts', checkout = 'cloudflare-worker/src/routes/billing_checkout.ts';
  const files = new Map([
    [writer, `db.exec(${JSON.stringify(CURRENT.replace('CREATE TABLE', 'CREATE TABLE IF NOT EXISTS'))});`],
    [deck, `async function deck() { return db.prepare(${JSON.stringify(OLD_SELECT)}).first().catch(() => null); }`],
  ]);
  const wrapper = "export function stripeCall(_env, _path, _body, opts) { return opts?.method ?? 'POST'; }";
  const versionHeader = "function stripeVersionHeaders(version = STRIPE_API_VERSION) { return { 'Stripe-Version': version }; }";
  const stripe = { ...raw, studioOSWrapper: digestOf([wrapper, versionHeader]) };
  const read = (method: string, path: string, opts: string) => `checkout.${method}('${path}', () => stripeCall({}, ${opts}));`;
  const source = (upgraded: boolean, legacyFields = false) => [
    "import { stripeCall } from './billing';", "const checkout = new Hono();", "const unrelated = '/invoices/upcoming';",
    read('get', '/overview', upgraded
      ? `'/invoices/create_preview', { customer: 'fixture'${legacyFields ? ", 'subscription_items[0][price]': 'obsolete'" : ''} }, { method: 'POST' }`
      : "'/invoices/upcoming', {}, { method: 'GET' }"),
    read('post', '/quote', "'/invoices/upcoming', {}, { method: 'GET' }"),
    read('post', '/unclear', "'/invoices/upcoming', {}, { method: 'GET', ...opts }"),
    read('post', '/override', "'/invoices/upcoming', {}, { method: 'GET', version: override }"),
    read('post', '/dynamic', "path, {}, { method: 'GET' }"),
    read('post', '/elsewhere', "'/customers', {}, { method: 'GET' }"),
    "checkout.get('/shadow', (stripeCall) => stripeCall({}, '/invoices/upcoming', {}, { method: 'GET' }));",
  ].join('\n');
  try {
    git('init', '-q');
    for (const [path, text] of files) { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text); }
    writeFileSync(join(dir, billing), `const STRIPE_API_VERSION = '2026-04-22.dahlia';\n${versionHeader}\n${wrapper}\n`);
    writeFileSync(join(dir, checkout), source(false));
    git('add', '.'); git('commit', '-qm', 'previous');
    const mirror = new ReadOnlyGit({ gitDir: join(dir, '.git') });
    await assert.rejects(auditStudioContracts({ git: mirror, commit: 'HEAD', stripe }), { code: 'PRODUCT_CONTRACT_PIN' });
    const before = await auditStudioContracts({ git: mirror, commit: git('rev-parse', 'HEAD'), stripe });
    writeFileSync(join(dir, checkout), source(true));
    git('add', '.'); git('commit', '-qm', 'replacement');
    const commit = git('rev-parse', 'HEAD');
    const after = await auditStudioContracts({ git: mirror, commit, stripe });
    assert.equal(before.financial.state, 'query-error');
    assert.equal(before.previews.incompatible, 2);
    assert.equal(after.previews.incompatible, 1);
    assert.deepEqual(after.previews.calls.map((one) => one.verdict), ['accepted-contract', 'incompatible', 'unknown', 'unknown', 'unknown']);
    assert.ok(after.previews.calls.every((one) => one.ref.commit === commit));
    assert.deepEqual(compareStudioContracts(before, after).calls.map((one) => one.state), ['replacement-verified', 'persists']);
    assert.equal(after.previews.calls[0]?.fields, 'mapped');
    writeFileSync(join(dir, checkout), source(true, true));
    git('add', '.'); git('commit', '-qm', 'endpoint only');
    const partial = await auditStudioContracts({ git: mirror, commit: git('rev-parse', 'HEAD'), stripe });
    assert.equal(partial.previews.calls[0]?.fields, 'legacy-fields');
    assert.equal(compareStudioContracts(before, partial).calls[0]?.state, 'persists');
    const uncertain = await auditStudioContracts({ git: mirror, commit, stripe: { ...stripe, studioOSWrapper: raw.studioOSWrapper } });
    assert.equal(uncertain.previews.incompatible, 0);
    assert.ok(uncertain.previews.calls.every((one) => one.verdict === 'unknown'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
