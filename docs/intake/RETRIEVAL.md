# Ingestion and retrieval

Finds approved research beside StudioOS code at one commit, quotes it with an exact citation, or says why it
cannot answer. This implements [issue #9](https://github.com/AxalNetwork/model/issues/9).

**It does not meet the issue's 98% thresholds yet.** See [Results](#results).

## Path of a source

1. `ingest` checks the right to index, then reads. It checks the revision, type and digest of what it got,
   parses it, and checks the right again before handing anything on.
2. Markdown is cited by line, DOCX and Google Docs by heading and paragraph, PDF by page, and sheets by
   range. A file that cannot be read with certainty is quarantined: encryption, undecided tracked changes,
   fonts without a character map, or any damage. Hidden, clipped, tiny and off-page text is dropped with a warning.
3. `EvidenceStore` keeps chunks, an SQLite FTS5 index, optional vectors and cached answers in one local file.

## Path of a question

1. The store decides which sources this reader may see now: rights, purpose, scope, lane, commit, age.
2. Only those are ranked. Word rarity is computed over them alone, so a hidden document cannot move a score.
3. `ask` quotes the best passage. It writes no text of its own. With a code graph, "Where is X defined?" is
   answered from the place the graph gives.
4. Conflicting documents cause a refusal that shows both. Code at the pinned commit outranks a document. Only a
   fresh observation can say what is running.
5. Just before release, every quoted passage is read again under the rights of that moment.

A refusal is worded the same whether evidence is hidden or absent. Withdrawals block reads at once;
`purge` then removes the text, index entries, vectors and cached answers, and reports what is left. It also
removes text whose rights have ended, so renewed rights need the source to be indexed again.

## Run it

```bash
node src/retrieval/cli.ts index-code --db ~/axal-private/evidence.db --access ~/axal-private/access.json --repo ~/StudioOS --commit 3623f3b15ad60125d276023c5792a72af5f82527 --match '\.(md|ts|toml|yml)$'
```

```bash
node src/retrieval/cli.ts ask --db ~/axal-private/evidence.db --access ~/axal-private/access.json --commit 3623f3b15ad60125d276023c5792a72af5f82527 "How long do rows stay in error_logs?"
```

`access.json` holds `{ reader, decisions, revocations, repositoryKey }`. `src/retrieval/test/cli.test.ts` builds a
complete one. Exit code 3 means a refusal.

## Results

Measured on 24 December 2026 with the word index alone.

| Measure | Synthetic, 45 cases | StudioOS dev, 30 cases | StudioOS held-out, 50 cases |
|---|---|---|---|
| Recall at 5 | 30/30 | 21/22 | **34/38 (89.5%)** |
| Cited an expected source | 30/31 | 26/32 | **32/46 (69.6%)** |
| Right answer in the quote | 30/30 | 12/22 | **17/38 (44.7%)** |
| Refused when it should | 14/15 | 8/8 | **10/12 (83.3%)** |
| Read without a right | 0 | 0 | **0** |

- The StudioOS sets use 7,538 files of the public repository at commit `3623f3b1`. A separate agent wrote
  the questions without seeing this code. No person has reviewed them.
- The table describes the committed code, but the true held-out run came just before its last fix. That run
  scored 34/38, 32/45, 18/38 and 10/12. A test then showed that words such as "does" and "where" were being
  weighed as content. The fix was kept because it is right, although one held-out answer was lost by it.
- The held-out set has now been seen, so a future claim needs a new one.
- The first dev run scored 3/22 right answers, while the synthetic set was already near perfect. Do not
  read the synthetic column as evidence of quality.
- "Cited an expected source" is strict. A useful passage from a file that the author did not list counts against it.
- No Drive document has been indexed. Research retrieval is tested on synthetic documents only.
- `qualified` also needs 98% right answers and refusals, 100 answerable and 20 unanswerable cases, and an
  independent reviewer. The case floors are ours, because the issue sets none.
- With the code graph from [issue #8](https://github.com/AxalNetwork/model/issues/8), both StudioOS columns stay the same. Only 3 of the 80 questions
  name a symbol that it holds. For 60 generated questions of the form "Where is X defined?", the right file
  rose from 38 to 60. The graph supplied both the questions and the answers, so this shows only that its hint is used.
- A local reranking model was not measured. Its weights could not be downloaded in that environment. The
  interfaces exist, and the included trigram embedder only catches spelling variants.

Reproduce the held-out column with the file pattern below and `eval --now <a time inside your rights> --cases fixtures/intake/retrieval/studioos-heldout.json`:

```text
^([^/]+\.md|wrangler\.toml|package\.json|documentation/.*\.md|cloudflare-worker/src/.*\.(ts|mjs|json|toml|md)|\.github/workflows/.*\.yml|(engineering-notifications|agent-compute)/.*\.(ts|mjs|py|md|toml|jsonc?))$
```

## Known faults

- It often finds the right file and quotes the wrong part of it. Longer questions in everyday words are worst.
- A question about something close to what the sources describe can be answered with the neighbour. Synthetic
  case `n42` asks about a medium encoder and is told about the small and large ones.
- In an index of only a few passages, one word that none of them uses can outweigh the rest and cause a refusal.
- Two held-out questions about live state were answered from documents.
- Claim checking compares words, numbers, names and polarity. It rejects some true paraphrases.
- Instruction-like text is found by pattern, so rewording can evade it. Quoting only, and random markers around
  text for a model, are the real protection.
- The PDF reader has no OCR and does not detect text hidden by colour or covered by a shape. It clips to the box
  around a path, not to its exact shape. It reads objects in file order, without the cross-reference table.
- It refuses some valid files: those over a fixed amount of work, and those with a symbol font that has no map.
