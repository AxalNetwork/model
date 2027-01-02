# Ingestion and retrieval

Finds approved research beside StudioOS code at one commit, quotes it with an exact citation, or says why it
cannot answer. This implements [issue #9](https://github.com/AxalNetwork/model/issues/9).

**It does not meet the issue's 98% thresholds yet.** See [Results](#results).

## Structured document development replay

The opt-in #326/#96 path binds structured rows and cell spans to the existing intake readers and index. Its frozen long-pack comparison records lexical retrieval, extraction, context budgets and storage cost. Current chunking remains the default. Review its source-format limits, unavailable states and measured results before using the experimental API. [Document intelligence](DOCUMENT_INTELLIGENCE.md)

## Path of a source

1. `ingest` checks the right to index, then reads. It checks the revision, type and digest of what it got,
   parses it, and checks the right again before handing anything on.
2. Markdown is cited by line, DOCX and Google Docs by heading and paragraph, PDF by page, and sheets by
   range. A file that cannot be read with certainty is quarantined: encryption, undecided tracked changes,
   fonts without a character map, or any damage. Hidden, clipped, tiny and off-page text is dropped with a warning,
   and so is struck out text in DOCX and Google Docs. There, a formula or a sign without a text leaves a `�` in its place. Pictures, headers, footers and
   footnotes are not indexed. The import counts each of these under `warnings`.
   A PDF page whose visible text is in doubt is held back, see [Held pages](#held-pages).
   Rows of a table in DOCX and Google Docs also carry the number of the table and the row, such as `Fees ¶2-7 (table 1 rows 1-6)`.
   A long table is cut into passages. One that begins inside the table has the column names in its heading, if the file marks the header row.
   The passage and the quote are chosen by the row that holds most of the question, not by words spread over several rows. A tab of a sheet, or a CSV file, counts as one table.
3. Code is cut along its structure: a route, function, table, job or React element with its comment is one passage and carries its name.
   Elements are named by their label, path or heading, workflow files by their workflow, and TOML sections by their queue or binding.
4. `EvidenceStore` keeps chunks, an SQLite FTS5 index, optional vectors and cached answers in one local file.
   An answer that used a code graph is kept for that very graph: repository, commit, manifest, indexer version and digest. If the graph does not give all of them, nothing is kept.
   A graph for another commit, one that cannot be read, and one that is replaced while a question runs are refused, with or without a kept answer.

5. Excel content is read as the sheet shows it: a date as `2025-06-04`, a share as `7.25%`, an amount with its currency or unit, `TRUE` or `FALSE`. A number keeps all
   its digits. Struck out cells and formats that show nothing are dropped with a warning. `number_format_unclear` counts formats whose currency or date the file does
   not name, or that choose by a rule of their own. The register is read with its stored numbers instead, because reviews are signed over its rows.

## Path of a question

1. The store decides which sources this reader may see now: rights, purpose, scope, lane, commit, age.
2. Only those are ranked. Word rarity is computed over them alone, so a hidden document cannot move a score. `--in`,
   `--role` and `--type` narrow the search further and never widen it.
3. A second ranking weighs how much of the question a passage covers, how close together, in which kind of file, and
   whether it has the form the question asks for, such as a duration. With a code graph, named routes, tables and symbols
   lead to where they are declared, and the functions that a good passage calls are looked at too.
4. A document that says at its top that it was replaced, archived or never approved cannot answer. A refusal then names that as its
   reason. A passage from a document is also dropped if it is about another company, fund, year, quarter or kind than the question names,
   or lacks the asked attribute or the asked sort of amount, such as money or a period.
5. `ask` quotes the best passage and writes no text of its own. Below a certainty of 0.45 it refuses and lists places to look. Certainty
   looks at how much of the question is covered, whether the name of the passage fits, how far it stands out from its rivals, and
   words of the question that no source uses. Documents have a certainty and a floor (0.6) of their own. A question for an amount is not answered by a passage without one.
6. Conflicting documents cause a refusal that shows both. That includes two that give different amounts for what was asked. Code at the pinned commit outranks a document. Only a
   fresh observation can say what is running.
7. An answer carries a note if a cited document was last checked more than 180 days ago.
   Another note tells if it names a code file that is not in the pinned commit, or that could not be checked (see [below](#is-a-file-missing)).
8. Just before release, every quoted passage is read again under the rights of that moment.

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

On the synthetic set every search reaches 30/30 recall, and the default gives 30/30 right answers and 15/15 refusals. That shows only that the
parts work together. No Drive document has been indexed.

### Venture documents

The real Axal VC research cannot be read here, so four invented venture studios stand in for it. They cover venture formation, funding,
investor research, startup operations, financial research, AI workflows and engineering. **All of it is offline evidence on invented text and
qualifies nothing.**

| Set | Documents | Questions with and without an answer | How it was used |
|---|---|---|---|
| A | 50 | 70 and 40 | To set the rules |
| B | 40 | 65 and 35 | Measured once with the rules of `7456d7f` frozen, then spent |
| C | 42 | 65 and 35 | To choose between methods |
| D | 45 | 70 and 40 | Measured once with the rules of `af871f2` frozen, then spent |

Separate model sessions of one account wrote B, C and D without sight of the program or of another set. No person has reviewed them.

Two ways to read documents were compared. `linked` is the default. `stated` judges a passage by its best single statement: whether it means what
was asked, is the right kind of answer (a price, a date, a name) and leaves no important part of the question out.

| Set | Search | Passage in 5 | Quotations that hold | Right answers | Right refusals |
|---|---|---|---|---|---|
| A | before | 64/70 | 19/24 | 19/70 | 37/40 |
| A | `linked` | 64/70 | 20/25 | 20/70 | 37/40 |
| A | `stated` | 68/70 | 36/37 | 36/70 | 39/40 |
| B | before | 54/65 | 24/28 | 24/65 | 32/35 |
| B | `linked` | 54/65 | 24/27 | 24/65 | 32/35 |
| B | `stated` | 53/65 | 27/32 | 27/65 | 31/35 |
| C | before | 47/65 | 22/28 | 22/65 | 30/35 |
| C | `linked` | 47/65 | 23/28 | 23/65 | 31/35 |
| C | `stated` | 49/65 | 26/28 | 26/65 | 34/35 |
| **D** | before | 56/70 | 27/31 | 27/70 | 36/40 |
| **D** | `linked` | 56/70 | 27/31 | 27/70 | 36/40 |
| **D** | `stated` | 57/70 | 29/34 | 29/70 | 35/40 |

"Before" is `main` at `bea6f99`. The index of a set takes 0.3 to 0.4 MB, and an answer about 0.05 s at the median. Repeat the other rows, with every field and kind of question, with:

```bash
node src/retrieval/test/venture.ts
```

What this says:

- **`stated` did not prove itself.** On set D, which it had never seen, it put 9 questions right and 8 wrong. Its large gain on set A comes from rules
  that were written with set A in view. It stays a choice and is not the default. It also takes about 1.4 times as long.
- **The smaller fixes hold.** They put 3 questions right on sets A and C and none wrong on any set: more ways in which a document says that it no longer
  applies or is a draft, also in its title, and regions and short names such as NPS that a text writes differently.
  A file that is stored twice also no longer counts as a rival to itself. None of the sets holds such a pair.
- **98% is far away on every measure**, and 38 to 41% of the questions of set D were answered.
- **Everyday wording is the wall.** `linked` answered 3 of 32 such questions on set D, and `stated` 2. "The builders' paperwork startup" for a company that
  writes tenders needs knowledge that shared words do not hold. More phrases would only fit the next set.
- On the 210 development questions about code nothing changed: every figure in the table above stayed the same.

### A local model that judges

A `Judge` is the way in for a model that compares meaning. It says for each passage how likely it answers, between 0 and 1. **None is approved, and none
was measured.** Pass one as `judge` to `ask`, for documents without code. This holds whatever the model says:

- It sees only passages this reader may read, after the checks on names, periods, drafts and replaced documents.
- It can turn a `weak_evidence` refusal into a quotation. It cannot lift another refusal, settle a disagreement or write text.
- Rights and withdrawals are read again after it has run.
- If it fails, or returns anything but one number between 0 and 1 for each passage, the word rules decide and a note says so.
- What it decided is not cached, because its approval can end.
- The host's list of adapters has to name its lowest value that counts, above 0.5, and the digest of the report that measured it. The gateway and
  the shelf of `src/inference` offer no judge yet.

Tried on development questions and left out, because cross-validation showed no gain:

| Idea | Result |
|---|---|
| Eight more ranking signals, such as rare names that several files share | Best passage right in 78 to 82 of 166, against 82 |
| Four more signals for certainty | 2 to 5 more right answers at the same number of wrong ones, within chance |
| Joining neighbouring words, "co-edit" as `coedit` | All pairs: 60/95 citations against 61/97. Hyphens only: no change |
| Business words for code questions as well | One right answer and one right file fewer. They now count for documents only |

Single failures that were looked at: `a35` quotes a document that names the right module, and its label lists other places. In `a38` the quotation reaches its
length limit three lines before the answer. `a39` finds the place and is not sure enough. `dq13` quotes the table row next to the right one.

## A question with several parts

`ask` looks for one passage that answers the question. Of "What did A raise, and how long is the notice period?" it answers one half and does not say which.
`askParts` in `parts.ts` splits such a question by fixed rules into at most four and sends each through `ask`. All parts are read again under the rights of the last moment.
The status is `partial` if a part is missing, and `open` names that part with its reason. It concludes nothing from the parts together: "which is larger" stays for the reader.

Measured on 170 questions made by joining two published ones of the sets A to D with "and", so the form is the one the rules expect:

| | `ask` | `askParts` | Each question alone |
|---|---|---|---|
| Right facts, of 205 | 13 | 80 | 79 |
| Quotations that answer neither part | 5 | 15 | not counted |
| Answers that miss a part and do not say so | 18 | 7 | |
| Time for all, s | 11.3 | 17.2 | |

It makes no part better than the question alone, and wrong quotations rise with the number of answers. So nothing calls it unless a host does, and `ask` is unchanged.
Names are only separated if they are compared or have one form, such as Fund I and Fund II. "The Netherlands and Flanders" stays one market.

## Is a file missing

- **Is there code that this reader may see?** `hasCode` goes through the files of the commit one by one and stops at the first that is allowed. Up to
  27 December 2026 it looked at 50 files only, so a reader could be told that there is none although a later file was open to them.
- **Is this path missing?** `codePath` says `present`, `missing` or `unknown`. `missing` needs three things: the index holds the full list of files of
  that commit, no filter applies, and this reader may see every indexed file of it. `index-code` stores the list, also the names that
  `--match` leaves out. An index built before has none, so index the commit again.
- **Everyone else gets `unknown`.** A hidden file and one that does not exist look the same, and neither note names a file.
- A suspension on a path still applies if the commit inventory is the only record of that path. An active byte withdrawal also blocks inventory-only answers when an unindexed path has no digest to check.
- The list goes when the repository is withdrawn, and when a file is removed from that commit. The note is worked out again for every answer, from the cache too.

The time grows with the number of files, and memory does not: 10,001 files take well under a second. Test it with:

```bash
node --disable-warning=ExperimentalWarning --test src/retrieval/test/visibility.test.ts
```

## Compare searches

The [semantic replay](SEMANTIC-REPLAY.md) has the paired metrics, synthetic runner and approved host launch instructions for #133, #134 and #215.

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
measured**: no weights are approved.

## Where a question goes wrong

`node src/retrieval/cli.ts diagnose --db … --access … --commit … --cases cases.json` names, for every failed question, the first stage that lost
the right passage. Its output holds ids, ranks, reasons and counts, and no question, source or quotation. For the invented studios:
`node src/retrieval/test/venture.ts --stages [stated] [--cases]`.

| Stage | What happened |
|---|---|
| `query` | The passage shares no word with the question, not even a related one |
| `search` | It matched, and was not among the 150 that are ranked |
| `ranking` | It was ranked, and another passage came first |
| `support` | It came first, and the part that was quoted does not hold the fact |
| `refusal` | It came first, and the question was refused |
| `answered_anyway` | Nothing answers the question, and something was quoted |

The questions in everyday words (`paraphrase` in A and B, `everyday` in C and D), with the default search:

| Set | Right | query | search | ranking | support | refusal |
|---|---|---|---|---|---|---|
| A | 7/30 | 0 | 0 | 9 | 0 | 14 |
| B | 0/25 | 3 | 0 | 17 | 0 | 5 |
| C | 0/30 | 7 | 0 | 14 | 0 | 9 |
| D | 3/32 | 2 | 0 | 21 | 0 | 6 |
| All | 10/117 | 12 | 0 | 61 | 0 | 34 |

- **Finding is not the problem.** In 95 of 107 failures the right passage was found and ranked. More synonyms can win back 12 at most.
- **Order is.** In 61 cases a passage that shares more words stood first. Telling them apart needs meaning, which is what a local reranker is for.
  In 29 of them the right passage is among the first five, and in 54 among the first twenty, which is what a reranker reads.
- **Doubt is next.** In 34 cases the right passage stood first and was refused. Lowering the limit would also let wrong ones through: 14 questions that
  nothing answers are answered already.
- `stated` moves set A from 7 to 16 of 30, and B, C and D together from 3 to 3 of 87. It stays off.

### Which amounts contradict each other

`quantity.ts` reads each amount with what it counts, its rate, period, stage and the words near it. Each amount is compared with the most similar one on the
other side. So a year, an id or another figure that both hold hides nothing (#221), and the order of the two sources does not matter.

- Values are whole millionths. "1.5 million" is 1,500,000, and 0.1 % is not 0.100001 %.
- Compatible units meet: 2 hours are 120 minutes. A month is 28 to 31 days. Nothing else is converted: no currency, and no percent into percentage points.
- A forecast does not contradict a result, nor money that was promised money that arrived. A year does not contradict one of its quarters.
- Fund I, version 2 and "notice period" are not Fund II, version 3 and "trial period".
- Passages are compared statement by statement, at most 12 statements of a passage and 16 amounts of a statement.
- Two reports of one kind, such as those of spring and autumn, are no rivals if the question says which one it means (`twins.ts`). The other report still counts
  against the certainty.

Measured on the six invented sets, all published and spent. Sets E and F were not looked at while the rules were made:

| | Before | After |
|---|---|---|
| Questions without a disagreement for which one was shown | 21 | 4 |
| Of these, refused for it | 5 | 1 |
| Questions with a disagreement for which it was shown | 10 of 23 | 10 of 23 |
| Right answers, default search, A to F | 164 of 462 | 166 of 462 |
| Right refusals, default search, A to F | 187 of 210 | 187 of 210 |
| Research bench: disagreements shown, wrongly shown | 4 of 9, 1 | 4 of 9, 0 |

So it says "the sources disagree" far less often without reason, and it does **not** find more of the real disagreements. A third check, for the amounts of the kind
that was asked for, found two more and cost two right answers, so it was left out.

### Contradictions that are not shown

17 questions of the four sets are about something on which two documents disagree. Seven are refused as a disagreement and one as a question about now,
eight are refused as `weak_evidence`, and one is answered from one side. In six of those eight refusals both documents are among the first five passages. So the
search finds them, and the word rules cannot tell that both statements are about the same thing. Comparing every pair of the first five passages would show one
more, and would call five questions disputed that are not. It was left out. More readers do not help either, because they use the same rule.

### A second look at the first passages

`STRATEGIES.reranked` takes the first 20 passages of a search among documents and orders them again ([#215](https://github.com/AxalNetwork/model/issues/215)).
**It is off.** Among code it does nothing. For each passage it reads six figures, all from the question and the passage: the old score as a share of the
best, how much of the question the best single statement speaks to, whether that is the kind of thing asked for, how much the headings speak to it, how many of the
names in the question are there, and whether it is about another name or period. Then:

- A document that says it is outdated or a draft goes to the end, and a copy goes behind everything that differs. Of two that fit equally well, the one looked at last goes first.
- A document that contradicts the first one stays at least as near to it as it was. The check compares figures and can take a neighbour for a contradiction, such as the same fee of another fund.
- Each passage keeps its old place, its figures and the rule that moved it. They hold no text, and `diagnose` prints them for the right passage.

The checks on support, names, age and rights come after it and are the same for every order. When a question fails, `diagnose` tells the cases apart: no words in common
(`query`), not among the candidates (`search`), wrong order (`ranking`), a quotation without the fact (`support`), and `refusal` with its reason, where
`conflicting_evidence` is a disagreement and `weak_evidence` is doubt.

```bash
node src/retrieval/cli.ts ask --strategy reranked --db … --access … --commit … "question"      # also eval and diagnose
node src/retrieval/test/benchmark.ts [<folder with corpus.json and cases.json> ...]            # counts and digests only
node src/retrieval/test/fit.ts                                                                 # how the weights were set
node src/retrieval/test/venture.ts --stages reranked
```

**Result.** The weights were set on sets A to D. The [plan](RERANK-PLAN.md) and the weights were committed before two unseen sets, E and F, were opened. "First" leaves
outdated documents and drafts out of every order, because `ask` ignores them in any case.

| Sets | Order | First | In 5 | In 20 | MRR | Claims that hold | Right answers | Right refusals | Wrong in costly fields |
|---|---|---|---|---|---|---|---|---|---|
| A–D, development | `words` | 160/270 | 209 | 241 | 0.675 | 92/114 | 92/270 | 131/150 | 3/51 |
| | `linked`, default | 173/270 | 226 | 251 | 0.728 | 94/111 | 94/270 | 136/150 | 3/51 |
| | `stated` | 184/270 | 229 | 252 | 0.756 | 118/131 | 118/270 | 139/150 | 2/51 |
| | `reranked` | 195/270 | 236 | 251 | 0.786 | 108/125 | 108/270 | 137/150 | 2/51 |
| **E and F, unseen** | `words` | 127/192 | 179 | 190 | 0.783 | 65/76 | 65/192 | 50/60 | 4/88 |
| | `linked`, default | 134/192 | 181 | 191 | 0.806 | 64/77 | 64/192 | 49/60 | 4/88 |
| | `stated` | 136/192 | 182 | 190 | 0.816 | 74/84 | 74/192 | 50/60 | 3/88 |
| | `reranked` | **143/192** | 188 | 191 | 0.843 | 70/82 | 70/192 | 49/60 | 3/88 |
| any | a local model that reranks | NOT_RUN | | | | | | | |

- **The target is not met, so the default stays.** The first passage answers 4.7 points more often (14 questions better, 5 worse), and 10 points were asked for.
  The other three conditions hold: support 83% → 85%, no more wrong statements in costly fields (4 → 3), 20 passages at most and no model call.
- With outdated documents and drafts left in, the gain would read 9.4 points. Half of that is only their removal, which `ask` does already.
- In everyday words: first 45 → 47 of 80 unseen, right answers 6 → 11 of 80. On sets A to D: 47 → 57 and 10 → 19 of 117. There, 48 questions
  are still lost in the order, 37 in refusals, 12 share no word with the answer and 1 quotation lacks the fact. Word rules are near their end here.
- **A better order gives few more answers.** Most right passages that now stand first are refused. A new rule for certainty, fitted on three sets and tried on the
  fourth, told right from wrong no better, so the limits are unchanged.
- E and F have been opened, so they are spent and guard against regressions only. Models run by the author's account wrote them, so they were unseen but not independent.

**A local model** may put the first passages in another order. The host sets `bounds` (at most 20 passages, 60,000 characters and 5 seconds unless it says otherwise),
`cancel`, and what a failure does. By default a failure is an error. With `onModelFault: 'keep_order'` the order stays as it was, and the answer carries a note. Rights are read again
before the call and after it. `compare` never counts a failed model as measured: it names `timed_out`, `malformed_scores` or `driver_failed`. What a model ordered is not kept in the
cache, because its approval can end. The key of a kept answer holds the limits and weights of the second look, and adapters from the host's list carry the digest of their weights in
their name, so other weights meet neither old vectors nor old answers. Vectors stored under a name without a digest are made again once.

### Replaced documents and drafts

`ask` never quotes a document that calls itself replaced, withdrawn, expired or a draft. `standing.ts` reads the title and the first 700 characters for such a notice. It must speak of the
document itself: "Version 1 is withdrawn", "replaces the 2023 text" and a table row `Cancelled | 12%` are no notices.

The rules were widened after sets E and F showed two drafts and four replaced documents that were quoted as current. Two lists of invented notices were then written by models that had not seen the rules:

| List | Rules | Outdated recognized | Drafts recognized | Current taken for something else |
|---|---|---|---|---|
| `notices-a`, unseen | before | 5/35 | 2/30 | 0/55 |
| | first widening | 18/35 | 9/30 | 0/55 |
| `notices-b`, unseen | before | 6/40 | 3/35 | 0/65 |
| | now | **13/40** | **15/35** | 1/65 |

- **Most freely worded notices are still missed**: 47 of 75 on the unseen list. Wording has no end, so the safe way is to say it in the register or in a plain line such as `Status: replaced by …`.
- List A was read to widen the rules a second time, so its present 34/35 and 27/30 show only that. List B was measured once on fixed rules (`a14cab1`). Afterwards the rules were narrowed once, because a
  table row in set D was taken for a notice. The figures of both lists stayed the same. The one false alarm is a glossary that explains the word "superseded".
- Both lists are now published in `fixtures/intake/` and spent. They come from models run by the author's account, so they were unseen but not independent.
- On the six spent sets the default now refuses 20 of 20 questions that only a draft answers (18 before), puts the current document first in 33 of 37 (26 before), and gives 164 right answers of 462 (158 before)
  with 187 of 210 right refusals (185 before). The rules were written after seeing these sets, so this is no evidence. The tables above keep the figures measured then.
  The weights of the second look are unchanged, and `fit.ts` names the three documents whose notice was not recognized when they were set.

### Comparing searches fairly

`compare` runs each arm over the same questions, index, rights, graph, filters and number of passages. It now also gives:

- `expanded`: search by words with related words and nothing else, so what the fixed list of synonyms adds can be seen alone.
- Gains and losses case by case against the default, wrong things said that the default did not say, and calls to a local model.
- Every cell that was not measured, with the reason: `no_approved_driver`, `no_graph`, `driver_failed`, `conditions_changed`, `rights_unreadable`.

A right can end by the clock alone, while the ledger stays as it was. So the sources a reader may see, the ledger, the index and the graph are
compared before and after every arm. If anything has changed, that arm's row is thrown away, the rest is not run, the result says `comparable: false`
and the command ends with code 3. A passage whose right ends while it is embedded leaves no vector.

**Before a real local model is compared:** (1) the owner approves its licence, digest and use; (2) the host lists it in the adapter file and pins that file's digest;
(3) the program that starts `main` passes the driver, `gatewayDriver` or `localModelsDriver`; (4) an unseen set with an independent author and reviewer
is frozen; (5) the hardware and its memory are written down; (6) `compare` runs once, and a gain counts only with no newly unsupported answer. Until then
`--models synthetic` shows that the path works, and nothing about quality. Trials of candidate weights are coordinated with Session 06.

**To go back**, revert the change. It stores nothing new.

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

### Whether the quotation says what the claim says

Sharing words is not enough: "A bought B" and "B bought A" share all of them. So each sentence of a claim has to be found in one statement of
its quotation, in order, by `entails` in `src/retrieval/relation.ts`. Active and passive, a phrase moved to the front, number words, units,
currencies and a short list of plain synonyms count as the same. Nothing is taken from a second source to complete a claim. What cannot be
shown is dropped, with one of these reasons:

| Reason | What is wrong with the claim |
|---|---|
| `relation_not_in_quote`, `word_order_differs` | It joins two facts, or swaps who does what |
| `condition_or_qualifier_dropped` | It leaves out "only if", "unless", "at most", "planned", or half of a condition |
| `scope_dropped` | It says of all what is said of some, or leaves out a place, or who said it |
| `quote_is_about_another_environment` | It leaves out that the statement is about one environment |
| `unit_dropped`, `unit_not_in_quote` | It leaves out "a month", or gives another unit |
| `time_differs` | It says that something is so, and the quotation says that it was |
| `opposite_polarity` | It denies what the quotation says, or says may for may not |
| `subject_not_in_quote` | The row of the table is about something else |
| `claim_is_another_kind_of_answer` | It gives no person for "who", no amount of money for "how much", and so on |

What the question names already may be left out, except a condition or a limit. In documents, whether a quotation is about the question is now counted with words of the same meaning.

Source text is split first, in `source-text.ts`. The split is only for the comparison: the stored quotation and its place stay as they are.

| Part | How it is compared |
|---|---|
| Prose, and comments of every form, with or without a semicolon | Like a document, with `entails` |
| A line that runs | Words, names, numbers and units have to agree, because it has no grammar to go by. A switch such as `exporterEnabled: false` has a direction |
| A value with a comment beside it | Together, if the comment holds every word of the claim, in its order and with its limits |
| A message in quotation marks | It proves nothing about what the program does: `only_in_a_message` |
| Code that was commented out | The same: `only_in_disabled_code` |
| The name of a function | The same, unless the claim gives a value: `only_in_a_name` |

A claim that repeats a sentence of the quotation word for word always holds. Before this, any line that ended in `;` or began with `//` was compared by words
only, so "Only an investor may read it" passed against `// Only a sponsor may read it.` (#132).

### How it was measured

`node src/retrieval/test/contrast.ts [dev|b|c] [--failures]` reads sets in which four claims share a passage: one in its own words, one
rewording and two that change a single thing. There are 13 such things, such as the actor, the currency or the condition.
`node src/retrieval/test/neighbours.ts` takes each answerable question of the four invented studios and compares the sentence that answers with the
closest sentence of another document. "Before" is commit `b9879f3`.

| Accepted | Before | Now |
|---|---|---|
| **Set B, unseen when measured:** false claims | 62/130 | **1/130** |
| true claims in the passage's words | 40/65 | 50/65 |
| true claims, freely reworded | 0/65 | 0/65 |
| **Set C, unseen when measured, after the last change:** false claims | 57/104 | **0/104** |
| true claims in the passage's words | 34/52 | 29/52 |
| true claims, reworded | 6/52 | 0/52 |
| Development set: false claims | 69/104 | 0/104 |
| true claims in the passage's words, and reworded | 47/52, 9/52 | 49/52, 41/52 |
| Questions of the studios: the sentence that answers | 176/267 | 190/267 |
| the closest sentence of another document | 193/270 | 117/270 |
| Engineering questions: true citations | 90/106 | 90/106 |
| quotations from unrelated questions | 6/526 | 6/526 |
| **quotations from the right area that miss the fact** | **94/106** | **94/106** |

What follows from it:

- **False claims are stopped, at a price.** On the two unseen sets together the true claims that pass went from 80 to 79 of 234. On set C alone
  they fell from 40 to 29 of 104.
- **It does not understand a free rewording.** Not one of 117 passed. A model has to stay with the words of the passage, and it is told so. Most
  others that fail need "it" traced over two sentences, or a table put into prose. Rules that guess there let false claims in.
- **Near misses among code and repository documents are not better.** The new rule for the kind of answer turned away 18 of the 94, but also 20 of the 90
  true citations, so it is not used there.
- All sets are published now, so none of them can qualify anything. One session's helpers wrote them, and no second person checked the labels.
  The 98% target for citations is not shown to be met.

Answers without a model are quotations, and they are the same as before on all four studios. A kept answer passes the same check
again before it is shown. A check takes 0.14 ms (95%: 0.36 ms), and took 0.04 ms (0.08 ms).

**To go back**, revert the change. Nothing stored depends on it.

### Claim bindings and literal quotations

A citation must match its source revision, digest and locator. For a clipped quotation, verify the containing statement in the authorized chunk as well as the literal excerpt. A quotation can be exact and still fail to support a claim if it leaves out a condition, attribution or denial. Any retained citation must independently satisfy the rights, standing, topic, environment and live-evidence checks. A current source cannot lend its standing to a draft.

| Refusal | What to check |
| --- | --- |
| `quote_not_in_source`, `locator_wrong`, `citation_changed` | Check the exact quotation, location and revision before checking meaning. |
| `quote_omits_material_context` | Restore the part of the quoted statement that changes the claim. |
| `reporting_period_dropped` | State the reporting period unless the question already binds it. |
| `relation_not_in_quote`, `opposite_polarity`, `number_not_in_quote`, `unit_not_in_quote` | Check who did what, the direction of the assertion, the exact quantity, the unit and the relationship between them. |
| `sources_disagree` | Reconcile the original sources. Compare the same entity, metric, period, stage and unit before calling it a dispute. |

Use the complete quotation if it answers the question. If the quotation needs a qualification that cannot be checked, or if equally authoritative sources disagree, return the existing refusal with permitted evidence for review. The deterministic checks leave some valid paraphrases unresolved. The disagreement matcher leaves figures finer than its supported precision unresolved. Claim support compares written numeric values without rounding.

Run the same author-visible development cases on a clean baseline and the candidate, using the same fixture file in each checkout. The command emits one row per case and an observed p95. Compare false accepts, valid claims, exact numeric comparisons and quote/locator fidelity by case ID.

```sh
node src/retrieval/test/claim-bindings.ts
node src/retrieval/test/contrast.ts dev --failures
node src/retrieval/test/contrast.ts b --failures
node src/retrieval/test/contrast.ts c --failures
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts src/retrieval/test/venture.ts --json
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts src/research/test/venture.ts
```

The contrast and venture fixtures are published development data. Use the same task and reader settings for a paired research comparison. Keep a retrieval miss separate from a comparison miss or a disagreement lost by the research layer. Issue #9 requires independent evidence on a separate population.

## Let a local model word the answer

`write(question, { ...options, writer })` gives a local model up to five numbered passages, marked as data, and asks for claims with an
exact quotation each. Every claim then passes `checkAnswer`. What does not hold is dropped and counted by reason. If the model fails or
nothing holds, the plain quotation stands. The model cannot overrule a refusal because sources disagree, and if a source is withdrawn
while it writes, nothing is released. No real model has been run with it.

## Held pages

The PDF reader does not draw a page. It follows what is painted before and after each letter, and holds the whole page if that does not settle what a
reader sees. A held page gives no passage, so it is in no search, answer or record. The other pages of the file stay.

| Disposition | Reason | What was found |
|---|---|---|
| `uncertain_visibility` | `text_painted_over` | A shape, image, gradient or thick line drawn later touches a letter |
| | `text_matches_background` | The text has nearly the colour of what lies behind it |
| | `text_over_image_or_pattern`, `text_colour_unknown` | The colour behind the text, or of the text, cannot be read from the file |
| | `text_partly_clipped` | A clip or the edge of the page cuts a letter or a line |
| | `text_struck_out`, `text_over_text`, `annotation_over_text` | A line through words, other letters in the same place, or a stamp, note or form field on top |
| `unsupported_structure` | `drawn_font`, `font_maps_disagree`, `text_used_as_clip`, `blend_or_mask`, `layer_depends_on_viewer` | The file uses something that this reader does not follow |
| | `reading_order_unclear`, `columns_interleaved` | Lines written in another order than they are read, or two columns written across |
| `image_only` | `image_only` | A scan, also one with invisible recognised text |

Everything else on a page is **verified**: text in a plain colour on white, on a plain rectangle or in a plain clip, with links, underlines and frames.

**The whole file** is refused, as before, for encryption, damage, a font without a map, or too much work. New: an object that is defined twice with different
contents counts only if the newest cross-reference table names the last version. Otherwise nobody can tell which one a viewer shows.

**An older reader.** The index records which version of the reader made the text of a PDF. Text of another version is not served from the moment the program
is updated: not in a search, not from a cached answer, and not through `serves` or `documentState`, which memory asks. The next import reads those files again.

**How often this is wrong.** On 111 pages of 19 PDFs from Chromium, LibreOffice, pdfTeX, Google Docs and others, 103 keep exactly the text they had. 8 are held.
On 6 of these a reader does lose something: on five pages text runs over the edge of the paper, and on one a heading is nearly invisible. The other 2 are a filled form and a
page with text added later, which a person could release by exporting a clean file. Pages on a background image or in a scan are always held. On two reports of
16 and 20 pages, reading takes about 0.5 seconds instead of 0.2 to 0.3.

**Not detected:** letters whose font draws another shape than its map says, if the font has no names for them. Text inside images is not read.

## Known faults

- A code line of more than 2,400 characters is kept in pieces. Each piece cites the whole line.
- It often finds the right file and quotes the wrong part of it. Longer questions in everyday words are worst.
- A question about something close to what the sources describe can be answered with the neighbour.
- A document is only known to be replaced or a draft if it says so near its top, in one of the usual ways, or if the register says so. Many free wordings are missed: 47 of 75 on an unseen list.
- Whether a passage names the right company or year is read from the words. A nickname or a translated name causes a refusal.
- Two documents that both answer can be taken for a disagreement if they measure slightly different things. The refusal shows both.
- When a question asks who, any two words in a row count as a full name, because the rule in `kind.ts` ignores capitals. Repaired, it changes 1 of 210 refusals and no answer of the
  default, and the weights of the second look would have to be set and measured again. So it is left for the next version of those weights.
- Claim checking compares words, numbers, names and polarity. It rejects some true paraphrases.
- In source text it knows comments by their marks and prose by its small words. A comment of three words, or in another language than English, can be taken for code.
- More than half of the real disagreements are still not shown, mostly because the two sources use different words.
- Instruction-like text is found by pattern, so rewording can evade it. Quoting only, and random markers around
  text for a model, are the real protection.
- The PDF reader has no OCR and does not draw the page. It holds a page if it is in doubt, also some pages that a person would accept.
- It refuses some valid files: those over a fixed amount of work, and those with a symbol font that has no map.
