import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ask, checkAnswer, judge, type Claim } from '../index.ts';
import { filterOf } from '../ask.ts';
import { about } from '../check.ts';
import { build, corpus, rights, toSource, withdraw, PURPOSE, decide } from './corpus.ts';

const Q = 'How many times does the relay queue retry a failed delivery?';
/** A true answer that `ask` gave, as a model could hand it in. */
async function answered(q = Q) { const b = build(), a = await ask(q, b.options); assert.equal(a.status, 'answered'); return { b, claims: a.claims.map(({ text, citations }): Claim => ({ text, citations })) }; }

test('a true answer with a true citation is verified', async () => {
  const { b, claims } = await answered();
  const r = await checkAnswer(Q, claims, b.options);
  assert.equal(r.status, 'verified');
  assert.equal(r.kept.length, claims.length);
});

test('a real quotation about something else is refused, however exact it is', async () => {
  const { b, claims } = await answered('What is SESSION_TTL_MINUTES?');
  const r = await checkAnswer(Q, claims, b.options);
  assert.equal(r.status, 'refused');
  assert.match(r.reason!, /^(?:quote_is_about_something_else|quote_does_not_name_the_subject)$/);
  assert.deepEqual(r.kept, []);
  assert.ok(r.leads.length, 'a refusal still says where to look');
});

test('forged citations are refused one by one', async () => {
  const forge: [string, (c: Claim) => Claim, RegExp][] = [
    ['a chunk that does not exist', (c) => ({ ...c, citations: [{ ...c.citations[0]!, chunkId: 'chk_none' }] }), /citation_not_available/],
    ['words that the source does not hold', (c) => ({ text: `${c.text} Twice.`, citations: [{ ...c.citations[0]!, quote: `${c.citations[0]!.quote} Twice.` }] }), /quote_not_in_source/],
    ['another digest', (c) => ({ ...c, citations: [{ ...c.citations[0]!, chunkDigest: `sha256:${'0'.repeat(64)}` }] }), /citation_changed/],
    ['another file under a real chunk', (c) => ({ ...c, citations: [{ ...c.citations[0]!, sourceId: 'r-flag' }] }), /citation_changed/],
    ['no citation at all', (c) => ({ ...c, citations: [] }), /no_citation/],
    ['another number', (c) => ({ ...c, text: c.text.replace(/\d+|one|two|three|four|five|six|seven/i, '99') }), /number_not_in_quote|quote_does_not_cover_claim/],
  ];
  for (const [name, f, why] of forge) {
    const { b, claims } = await answered(), r = await checkAnswer(Q, [f(claims[0]!)], b.options);
    assert.equal(r.status, 'refused', name); assert.match(r.reason!, why, name);
  }
});

test('one bad claim is dropped and named, and the good one stays', async () => {
  const { b, claims } = await answered();
  const r = await checkAnswer(Q, [...claims, { text: 'The queue also sends a letter.', citations: claims[0]!.citations }], b.options);
  assert.equal(r.status, 'partial');
  assert.equal(r.kept.length, claims.length);
  assert.equal(r.dropped.length, 1);
});

test('a withdrawn source and a newer revision are told apart', async () => {
  const one = await answered(), source = one.claims[0]!.citations[0]!, doc = corpus.documents.find((d) => d.id === source.sourceId)!;
  one.b.state.ledger = withdraw([], rights(doc));
  const gone = await checkAnswer(Q, one.claims, one.b.options);
  assert.deepEqual([gone.status, gone.reason], ['refused', 'citation_not_available']);
  assert.ok(!JSON.stringify(gone.leads).includes(source.sourceId), 'a lead does not reveal a withdrawn source');

  const two = await answered();
  assert.equal(doc.lane, 'research');
  two.b.store.putDecisions(decide(rights(doc), 'r2'));
  two.b.store.putSource(toSource({ ...doc, revision: 'r2', text: `${doc.text}\n\nReviewed again.` }), { purpose: PURPOSE, now: '2026-01-15T00:00:00Z', ledger: [] });
  const old = await checkAnswer(Q, two.claims, two.b.options);
  assert.deepEqual([old.status, old.reason], ['refused', 'citation_is_stale']);
});

test('two documents that disagree cause a refusal that shows both', async () => {
  const q = 'What is the reader budget limit per task?', b = build(), a = await ask(q, b.options);
  assert.equal(a.reason, 'conflicting_evidence');
  const { a: left, b: right } = a.conflicts[0]!;
  const proposed = [left, right, left].map((citation) => ({ text: citation.quote, citations: [citation] }));
  const r = await checkAnswer(q, proposed, b.options);
  assert.deepEqual([r.status, r.reason], ['refused', 'conflicting_evidence']);
  const pair = [left.chunkId, right.chunkId].sort().join('/');
  assert.equal(r.conflicts.filter((c) => [c.a.chunkId, c.b.chunkId].sort().join('/') === pair).length, 1);
});

test('a document cannot answer what is running now', async () => {
  const { b, claims } = await answered();
  const r = await checkAnswer('Is the relay queue running right now?', claims, b.options);
  assert.equal(r.reason, 'needs_live_observation');
});

test('without a current ledger nothing is said', async () => {
  const { b, claims } = await answered();
  const r = await checkAnswer(Q, claims, { ...b.options, ledger: () => { throw new Error('offline'); } });
  assert.deepEqual([r.status, r.reason, r.leads], ['refused', 'revocation_state_unavailable', []]);
});

test('rights that end while a reranker runs still count', async () => {
  const { b, claims } = await answered(), doc = corpus.documents.find((d) => d.id === claims[0]!.citations[0]!.sourceId)!;
  const reranker = { local: true as const, model: 'slow', score: async (_q: string, texts: string[]) => { b.state.ledger = withdraw([], rights(doc)); return texts.map(() => 0); } };
  const r = await checkAnswer(Q, claims, { ...b.options, reranker });
  assert.deepEqual([r.status, r.reason], ['refused', 'evidence_withdrawn']);
  assert.ok(!r.leads.some((l) => l.sourceId === doc.id), 'nor is it named as a place to look');
});

test('a document loses against the code of this commit, and a claim must give the amount that was asked for', async () => {
  const b = build(), q = 'Is the batch exporter enabled by default?', a = await ask(q, b.options), c = a.conflicts.find((x) => x.resolution === 'code_over_research')!;
  const side = c.a.lane === 'research' ? c.a : c.b, r = await checkAnswer(q, [{ text: side.quote, citations: [side] }], b.options);
  assert.deepEqual([r.status, r.reason], ['refused', 'the_code_says_otherwise']);
  const true_ = await answered(), words = 'The relay queue retries a failed delivery', cite = true_.claims[0]!.citations[0]!;
  const swapped = await checkAnswer(Q, [{ text: `The Stripe ${cite.quote.replace(/^The /, '')}`, citations: [cite] }], true_.b.options);
  assert.equal(swapped.reason, 'name_not_in_quote');
  for (const text of [`Stripe ${cite.quote}`, `${cite.quote} (Stripe)`, `${cite.quote}  Tim`]) assert.equal((await checkAnswer(Q, [{ text, citations: [cite] }], true_.b.options)).reason, 'name_not_in_quote', text);
  for (const locator of [{ kind: 'lines', end: 3 }, { kind: 'lines', start: 'line 900', end: 3 }, { ...cite.locator, path: 'src/other.ts' }]) assert.equal((await checkAnswer(Q, [{ text: cite.quote, citations: [{ ...cite, locator: locator as never }] }], true_.b.options)).status, 'refused');
  const vague = await checkAnswer(Q, [{ text: words, citations: [cite] }], true_.b.options);
  assert.deepEqual([vague.status, vague.reason], ['refused', 'claim_gives_no_amount']);
});

test('a passage about another table is not an answer, however alike the sentences are', () => {
  const h = { title: 'docs/retention.md', heading: [], sourceId: 'docs/retention.md' } as never, q = 'How long are rows in error_logs kept before the cleanup job deletes them?';
  const of = (t: string) => about(q, t, h, t, new Map([...'long row error_log error log kept before cleanup job delet'.split(' ')].map((x) => [x, 1])));
  assert.equal(of('Rows in `audit_logs` are kept for 90 days before the cleanup job deletes them.').reason, 'quote_does_not_name_the_subject');
  assert.equal(of('Rows in `error_logs` are kept for 14 days before the cleanup job deletes them.').reason, 'quote_is_about_the_question');
  const more = (question: string, quote: string, text: string) => about(question, quote, { ...(h as object), text } as never, quote, new Map([['retry', 1], ['time', 1], ['long', 1], ['row', 1]])).ok;
  assert.ok(more('How many times does `relayQueue` retry?', 'It retries 5 times.', '`relayQueue` reads jobs. It retries 5 times.'), 'the name stands one sentence earlier');
  assert.ok(more('How many times does relayQueue retry?', 'The relay queue retries 5 times.', ''), 'the same name, written apart');
  assert.ok(!more('How long do rows in error_logs stay, see docs/retention.md?', 'Rows in `audit_logs` stay 90 days.', 'Rows in `audit_logs` stay 90 days. Rows in `error_logs` stay 14 days.'));
});

test('a passage always supports its own words, whatever the names in it look like', () => {
  for (const t of ['const keepRows = LIMIT_ROWS * HTTPServer.maxAge;', 'The IoT `exportRowsV2` job ends after 5 minutes.', 'Rows in dbo.AuditLog2 stay for 90 days, says ISO_8601.', 'class DOMParser extends XMLReader { MAX = 3 }', 'Über 5 Tage bleibt der Eintrag.']) assert.deepEqual([t, judge(t, t).verdict], [t, 'supported']);
});

test('the same number in another unit is another amount', () => {
  const v = (claim: string, quote: string) => judge(claim, quote).verdict;
  assert.notEqual(v('Evidence is retained for 14 hours', 'Evidence is retained for 14 days.'), 'supported');
  assert.notEqual(v('The lease ends after 72 minutes', 'The lease ends after 72 hours.'), 'supported');
  assert.notEqual(v('The timeout is 30 ms', 'The timeout is 30 s, and 40 ms for reads.'), 'supported');
  assert.notEqual(v('Evidence is retained for 14 minutes', 'Evidence is retained: 14.'), 'supported');
  assert.equal(judge('The harbour vault keeps the signed evidence safe for 14 minutes', 'The harbour vault keeps the signed evidence safe for 14.').reason, 'unit_not_in_quote');
  for (const [c, q] of [['Evidence is retained for 14 days', 'Evidence is retained for 14 days.'], ['The timeout is 30 seconds', 'The timeout is 30s.'], ['Evidence retention is 14 days', 'EVIDENCE_RETENTION_DAYS = 14'], ['The timeout is 500 ms', 'timeoutMs: 500'], ['The queue retries 5 times', 'The queue retries 5 times.']] as const) assert.notEqual(judge(c, q).reason, 'unit_not_in_quote', c);
});

test('a fact about one environment is not passed off as one about another or about all', async () => {
  const text = 'Production evidence is retained for 14 days in the harbour vault.';
  const b = build(':memory:', [...corpus.documents, { id: 'r-vault', lane: 'research', title: 'Harbour vault', text }]);
  const claims = (await ask('How long is production evidence retained in the harbour vault?', b.options)).claims.map(({ citations }) => citations);
  assert.ok(claims.length);
  const check = async (q: string, t: string) => { const r = await checkAnswer(q, [{ text: t, citations: claims[0]! }], b.options); return r.status === 'verified' ? 'verified' : r.reason; };
  assert.equal(await check('How long is evidence retained in the harbour vault?', 'Evidence is retained for 14 days in the harbour vault'), 'quote_is_about_another_environment');
  assert.equal(await check('How long is staging evidence retained in the harbour vault?', 'Evidence is retained for 14 days in the harbour vault'), 'quote_is_about_another_environment');
  assert.equal(await check('How long is evidence retained in the harbour vault?', 'Production evidence is retained for 14 days in the harbour vault'), 'verified');
  assert.equal(await check('How long is production evidence retained in the harbour vault?', 'Evidence is retained for 14 days in the harbour vault'), 'verified');
});

test('a current citation cannot carry a draft citation into a released claim', async () => {
  const text = 'The relay queue retries a failed delivery 5 times.';
  const current = { id: 'relay-current', lane: 'research' as const, title: 'Relay queue retry policy', text };
  const draft = { ...current, id: 'relay-draft', title: 'Relay queue retry policy (draft)' };
  const b = build(':memory:', [current, draft]);
  try {
    const citations = [draft, current].map((doc) => {
      const hit = b.store.recheck(toSource(doc).chunks[0]!.id, filterOf(b.options))!;
      return { chunkId: hit.chunkId, sourceId: hit.sourceId, lane: hit.lane, revision: hit.revision,
        locator: hit.locator, quote: hit.text, chunkDigest: hit.digest, rightsKey: hit.rightsKey, fileDigest: hit.fileDigest };
    });
    const checked = await checkAnswer(Q, [{ text, citations }], b.options);
    assert.equal(checked.status, 'verified');
    assert.deepEqual(checked.kept[0]?.citations.map((c) => c.sourceId), [current.id]);
  } finally { b.store.close(); }
});
