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
3. Code is cut along its structure: a route, function, table, job or React element with its comment is one passage and carries its name.
   Elements are named by their label, path or heading, workflow files by their workflow, and TOML sections by their queue or binding.
4. `EvidenceStore` keeps chunks, an SQLite FTS5 index, optional vectors and cached answers in one local file.

## Path of a question

1. The store decides which sources this reader may see now: rights, purpose, scope, lane, commit, age.
2. Only those are ranked. Word rarity is computed over them alone, so a hidden document cannot move a score. `--in`,
   `--role` and `--type` narrow the search further and never widen it.
3. A second ranking weighs how much of the question a passage covers, how close together, in which kind of file, and
   whether it has the form the question asks for, such as a duration. With a code graph, named routes, tables and symbols
   lead to where they are declared, and the functions that a good passage calls are looked at too.
4. `ask` quotes the best passage and writes no text of its own. Below a certainty of 0.45 it refuses and lists places to look. Certainty
   looks at how much of the question is covered, whether the name of the passage fits, how far it stands out from its rivals, and
   words of the question that no source uses. A question for an amount is not answered by a passage without one.
5. Conflicting documents cause a refusal that shows both. Code at the pinned commit outranks a document. Only a
   fresh observation can say what is running.
6. An answer carries a note if a cited document was last checked more than 180 days ago, or names a code file that is not in the
   pinned commit.
7. Just before release, every quoted passage is read again under the rights of that moment.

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

**Still far below 98%.** Measured on 25 December 2026 with search code frozen at commit `61dfb18`, on 159 questions about
StudioOS at commit `3623f3b1` (13,011 files). Separate agents wrote them and this session never read them. Their digest,
`sha256:fa2929a5…`, was taken before the search code was finished. The set was measured once.

| Search | Right file in 5 | Right passage in 5 | Citation at the right passage | Right answers | Refused when it should | p50 / p95 | Memory |
|---|---|---|---|---|---|---|---|
| Pull request 55 | 100/128 (78%) | 79/128 (62%) | 30/90 (33%) | 26/128 (20%) | 26/31 (84%) | 367 / 702 ms | 411 MB |
| `words`: word search | 98/128 (77%) | 78/128 (61%) | 28/67 (42%) | 27/128 (21%) | 24/31 (77%) | 295 / 759 ms | 656 MB |
| `context`: and the whole file, related words | 104/128 (81%) | 88/128 (69%) | 29/71 (41%) | 28/128 (22%) | 22/31 (71%) | 508 / 1138 ms | 850 MB |
| `ranked`: and a second ranking | 107/128 (84%) | 91/128 (71%) | 41/64 (64%) | 37/128 (29%) | 27/31 (87%) | 494 / 1058 ms | 1118 MB |
| **`linked`: and the code graph (default)** | **108/128 (84%)** | **91/128 (71%)** | **42/65 (65%)** | **38/128 (30%)** | **27/31 (87%)** | 537 / 1265 ms | 1121 MB |
| `linked` on the old way of cutting files | 108/128 (84%) | 92/128 (72%) | 39/65 (60%) | 37/128 (29%) | 29/31 (94%) | 552 / 1297 ms | 1063 MB |

What this says:

- The second ranking brings most of the gain. The code graph and the new way of cutting files add one to five cases, which
  is within chance on a set of this size.
- The default refuses 74 of the 128 questions that have an answer. A refusal now lists places to look.
- Most misses use other words than the code does. On development questions, no floor on certainty reached 98%:
  accepting only the surest answers gave 71%. Closing the gap needs a model that compares meaning.
- "Right answer" is strict: the quotation has to stand at a listed place and hold the fact. The set is spent now.
- One question that also stood in the development set was dropped by a rule fixed before the run.
- No person has reviewed the questions, so `qualified` stays false whatever the figures.
- Latency was taken while other work ran on the same four processors. The index is 463 MB and takes about a minute to build.
- The figures of 24 December (89.5% recall, 69.6% support) came from another set, a smaller corpus and a looser rule that
  asked for the right file only. They cannot be compared with these.

### Since then, on development questions

The work after that measurement was tuned and tested on 210 development questions, 166 of them with an answer. **These figures do not
qualify anything**, and they cannot be compared with the table above. A fresh set by other people is needed for that.

| On development questions | Right file in 5 | Right passage in 5 | Citation at the right passage | Right answers | Refused when it should | Refused although it had an answer |
|---|---|---|---|---|---|---|
| Search of the table above, floor 0.3 | 146/166 | 131/166 | 67/118 (57%) | 62/166 | 36/44 | 68/166 |
| New certainty, floor 0.3 | 146/166 | 131/166 | not split out | 68/166 | 35/44 | not split out |
| **New certainty, floor 0.45 (default)** | **146/166** | **131/166** | **61/97 (63%)** | **54/166** | **38/44** | **89/166** |
| Old certainty, floor 0.45 | 146/166 | 131/166 | not split out | 40/166 | 38/44 | not split out |

- The new certainty tells good quotations from bad ones better: at the same floor and the same refusals it gives 14 more right answers.
- The default floor went up because a wrong quotation costs more than a refusal with places to look. It gives fewer answers than before.
- Cutting React and workflow files by structure changed little: the first passage was right in 86 cases instead of 85.
- Six more ranking signals brought nothing in cross-validation and were left out.
- `citationCoverage` counts supported citations over all questions that have an answer, so a refusal cannot raise it. It must reach 98% too.

On the synthetic set every search reaches 30/30 recall, 29/30 right answers and 15/15 refusals. That shows only that the
parts work together. No Drive document has been indexed.

## Compare searches

```bash
node src/retrieval/cli.ts compare --db ~/axal-private/evidence.db --access ~/axal-private/access.json --commit 3623f3b15ad60125d276023c5792a72af5f82527 --cases ~/axal-private/cases.json --graph ~/axal-private/graph.db --models synthetic
```

It runs every search over the same questions, one after another, and prints counts, latency, memory and index size. The
last line lists the ids of failed cases and no question text. Keep real questions and answers out of Git.

`--models` adds searches with a local embedder, a reranker, or both, by the names in a list that the host approved. The list is a
JSON file, `retrieval-adapters/1`, with the driver, model, digest, approver and expiry of each. `AXAL_ADAPTERS` holds its path and
`AXAL_ADAPTERS_SHA256` its digest. An edited list is refused, and nothing on the command line can load code. The approval is checked at
every call, so a model stops when it ends. `gatewayDriver` runs an entry through the gateway of `src/inference`, and `localModelsDriver`
through its `LocalModels`. The command itself has no real driver yet, because no model is approved. `synthetic`
uses two stand-ins that know no meaning. A model that is not local is refused before it sees a passage. **No real model was
measured**: no weights are approved, and the download host is blocked in this environment.

## Check an answer that a model wrote

`checkAnswer(question, claims, options)` returns the claims that hold, those it dropped with a reason, and `verified`,
`partial` or `refused`.

| Refused because | Reason given |
|---|---|
| The quotation is real and about something else | `quote_is_about_something_else`, `quote_does_not_name_the_subject` |
| An amount was asked for and none is given | `claim_gives_no_amount` |
| The source has a newer revision | `citation_is_stale` |
| The source is withdrawn, hidden or invented | `citation_not_available`, `evidence_withdrawn` |
| The quotation, its digest or its line numbers were changed | `quote_not_in_source`, `citation_changed`, `locator_wrong` |
| The claim names someone the quotation does not | `name_not_in_quote` |
| The number is right and its unit is not | `unit_not_in_quote` |
| The quotation speaks of an environment that was not asked for and the claim leaves out | `quote_is_about_another_environment` |
| Sources disagree, or the code or an observation says otherwise | `sources_disagree`, `the_code_says_otherwise`, `an_observation_says_otherwise` |
| It is about now, and no fresh observation says so | `needs_live_observation` |

On development questions it accepted 90 of 106 true citations and 6 of 526 quotations picked from unrelated questions. It
cannot tell a near miss: 94 of 106 quotations from the right area that miss the fact were accepted. Up to one word in five of a
claim may be missing from its quotation, unless it is a name, a number or an environment. So an invented adverb, or a name in small letters, can pass.

## Let a local model word the answer

`write(question, { ...options, writer })` gives a local model up to five numbered passages, marked as data, and asks for claims with an
exact quotation each. Every claim then passes `checkAnswer`. What does not hold is dropped and counted by reason. If the model fails or
nothing holds, the plain quotation stands. The model cannot overrule a refusal because sources disagree, and if a source is withdrawn
while it writes, nothing is released. No real model has been run with it.

## Known faults

- A code line of more than 2,400 characters is kept in pieces. Each piece cites the whole line.
- It often finds the right file and quotes the wrong part of it. Longer questions in everyday words are worst.
- A question about something close to what the sources describe can be answered with the neighbour.
- Synthetic case `a15` asks when an alarm fires. The source says so in other words, and the search refuses.
- In an index of only a few passages, one word that none of them uses can outweigh the rest and cause a refusal.
- Claim checking compares words, numbers, names and polarity. It rejects some true paraphrases.
- Instruction-like text is found by pattern, so rewording can evade it. Quoting only, and random markers around
  text for a model, are the real protection.
- The PDF reader has no OCR and does not detect text hidden by colour or covered by a shape. It clips to the box
  around a path, not to its exact shape. It reads objects in file order, without the cross-reference table.
- It refuses some valid files: those over a fixed amount of work, and those with a symbol font that has no map.
