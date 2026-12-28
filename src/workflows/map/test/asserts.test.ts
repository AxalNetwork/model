import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertedRequests, mountsIn, samePath, severalRouters } from '../asserts.ts';

const told = (text: string): string[] => assertedRequests(text).map((one) => `${one.name ?? '-'}${one.skipped ? ' (skipped)' : ''}: ${one.method ?? '?'} ${one.path.replaceAll('\u0001', '{}')} ${one.statuses.join()} ${one.texts.join()}`.trimEnd());
const inCase = (body: string, before = ''): string => `${before}\ntest('one', async () => {\n${body}\n});\n`;

test('a request is joined to the comparison of its own answer', () => {
  const cases: [string, string[]][] = [
    [inCase("const answer = await app.request('/a/1', { method: 'POST' });\nassert.equal(answer.status, 403);\nassert.equal((await answer.json()).code, 'not_yours');"), ['one: POST /a/1 403 not_yours']],
    [inCase("assert.equal((await app.request(`/a/${id}/b?x=1`)).status, 404);"), ['one: GET /a/{}/b 404']],
    [inCase("const { status, body } = await call('DELETE', '/a/1');\nassert.equal(status, 409);\nassert.match(body.code, /in_use/);"), ['one: DELETE /a/1 409 /in_use/']],
    [inCase("const [a, b] = await Promise.all([app.request('/a'), app.request('/b')]);\nassert.deepEqual([a.status, b.status], [200, 403]);"), ['one: GET /a 200', 'one: GET /b 403']],
    [inCase("expect((await app.request('/a')).status).toBe(401);"), ['one: GET /a 401']],
    [inCase("assert.deepEqual(await call('PUT', '/a'), { status: 403, body: { code: 'no' } });"), ['one: PUT /a 403 no']],
    // The name gets another answer. Each comparison belongs to the answer before it.
    [inCase("let r = await app.request('/a');\nassert.equal(r.status, 200);\nr = await app.request('/b');\nassert.equal(r.status, 403);"), ['one: GET /a 200', 'one: GET /b 403']],
    [inCase("await app.request(new Request('https://x.test/a', { method: 'PATCH' }));"), ['one: PATCH /a']],
  ];
  for (const [text, want] of cases) assert.deepEqual(told(text), want, text);
});

test('helpers of the file are read with what the case hands them', () => {
  const call = "async function call(path, method = 'GET', body) {\n  const res = await guarded(() => app.request(`/api/deals${path}`, { method, body }));\n  return { status: res.status, body: await res.json() };\n}\nconst decide = (id, body) => call(`/${id}/decide`, 'POST', body);\n";
  assert.deepEqual(told(inCase("assert.equal((await call('/1')).status, 200);\nassert.equal((await decide(7, {})).status, 403);", call)), ['one: GET /api/deals/1 200', 'one: POST /api/deals/7/decide 403']);
  // It sends two requests, so nobody can say whose answer it gives.
  assert.deepEqual(told(inCase("assert.equal((await both()).status, 403);", "const both = async () => { if (x) return app.request('/a'); return app.request('/b'); };")), []);
});

test('what does not show an expected answer is not told as one', () => {
  const cases: [string, string[]][] = [
    // Another value is compared, or the status of something else.
    [inCase("const r = await app.request('/a');\nassert.equal(r.body.status, 403);\nassert.equal(other.status, 403);"), ['one: GET /a']],
    [inCase("const r = await app.request('/a');\nassert.notEqual(r.status, 403);"), ['one: GET /a']],
    [inCase("await app.request('/a', init);\nawait send('/b');"), ['one: ? /a', 'one: ? /b']],
    ["test.skip('one', async () => { assert.equal((await app.request('/a')).status, 403); });", ['one (skipped): GET /a 403']],
    ["test('one', { skip: true }, async () => { assert.equal((await app.request('/a')).status, 403); });", ['one (skipped): GET /a 403']],
    ["describe.skip('all', () => { it('one', async () => { assert.equal((await app.request('/a')).status, 403); }); });", ['one (skipped): GET /a 403']],
    // Outside every case, and a path in a comment.
    ["const r = await app.request('/a');\n// assert.equal((await app.request('/b')).status, 403)", []],
  ];
  for (const [text, want] of cases) assert.deepEqual(told(text), want, text);
});

test('a part that a test puts in fits a parameter, and never a fixed word', () => {
  assert.equal(samePath('/deals/\u0001/decide', '/deals/:id/decide'), true);
  assert.equal(samePath('/deals/1/\u0001', '/deals/:id/decide'), false);
  assert.equal(samePath('/deals/1', '/deals/:id/decide'), false);
  const text = "import deals from '../src/routes/deals.ts';\nconst { default: desk } = await import('../src/routes/admin_deals.ts');\nnew Hono().route('/deals', deals).route('/admin', desk); app.route(`/x/${y}`, deals);";
  assert.deepEqual([mountsIn(text, 'worker/src/routes/deals.ts'), mountsIn(text, 'worker/src/routes/admin_deals.ts'), mountsIn(text, 'worker/src/routes/other.ts')], [['/deals'], ['/admin'], []]);
  assert.deepEqual([severalRouters(text), severalRouters("import deals from '../src/routes/deals.ts'")], [true, false]);
});
