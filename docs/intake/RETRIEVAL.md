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
   A PDF page whose visible text is in doubt is held back, see [Held pages](#held-pages).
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
4. A document that says at its top that it was replaced, archived or never approved cannot answer. A refusal then names that as its
   reason. A passage from a document is also dropped if it is about another company, fund, year, quarter or kind than the question names,
   or lacks the asked attribute or the asked sort of amount, such as money or a period.
5. `ask` quotes the best passage and writes no text of its own. Below a certainty of 0.45 it refuses and lists places to look. Certainty
   looks at how much of the question is covered, whether the name of the passage fits, how far it stands out from its rivals, and
   words of the question that no source uses. Documents have a certainty and a floor (0.6) of their own. A question for an amount is not answered by a passage without one.
6. Conflicting documents cause a refusal that shows both. That includes two that give different amounts for what was asked. Code at the pinned commit outranks a document. Only a
   fresh observation can say what is running.
7. An answer carries a note if a cited document was last checked more than 180 days ago, or names a code file that is not in the
   pinned commit.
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

The real Axal VC research cannot be read here, so two invented venture studios stand in for it. Both have questions in ten fields, from
fundraising to Cloudflare. **All of it is offline evidence on invented text and qualifies nothing.**

- **Set A**: 50 documents, 70 questions with an answer and 40 without. It was used to set the rules for documents.
- **Set B**: 40 documents, 65 and 35 questions. Another session wrote it without sight of the program or of set A. It was measured once
  with the rules frozen at `7456d7f`. It is published here, so it is spent and only guards against regressions.

| | A before | A now | B before | B now |
|---|---|---|---|---|
| Quotations that hold | 12/41 (29%) | 19/24 (79%) | 26/52 (50%) | **24/28 (86%)** |
| Right refusals | 22/40 (55%) | 37/40 (93%) | 16/35 (46%) | **32/35 (91%)** |
| Right answers | 12/70 (17%) | 19/70 (27%) | 26/65 (40%) | **24/65 (37%)** |
| Questions in everyday words answered | 2/30 | 6/30 | 0/25 | **0/25** |

"Before" is `main` at `7cb4aa7`. Repeat the figures, by field and by kind of question, with:

```bash
node src/retrieval/test/venture.ts
```

What this says:

- On documents it was wrong as often as right. The old certainty, set on code, told right from wrong like a coin (AUC 0.48).
- It now says far fewer wrong things, at the cost of two right answers on set B. It still falls short of 98% on every measure.
- The right passage is among the first five for 54 of 65 questions of set B, and only 24 are answered. Questions in everyday words are found and then refused, because
  shared words do not show that a passage answers. A model that compares meaning is needed, and none is approved.
- The questions were written by model sessions of one account and no person has reviewed them.
- On the 210 development questions about code nothing changed: every figure in the table above stayed the same.

Tried on development questions and left out, because cross-validation showed no gain:

| Idea | Result |
|---|---|
| Eight more ranking signals, such as rare names that several files share | Best passage right in 78 to 82 of 166, against 82 |
| Four more signals for certainty | 2 to 5 more right answers at the same number of wrong ones, within chance |
| Joining neighbouring words, "co-edit" as `coedit` | All pairs: 60/95 citations against 61/97. Hyphens only: no change |
| Business words for code questions as well | One right answer and one right file fewer. They now count for documents only |

Single failures that were looked at: `a35` quotes a document that names the right module, and its label lists other places. In `a38` the quotation reaches its
length limit three lines before the answer. `a39` finds the place and is not sure enough. `dq13` quotes the table row next to the right one.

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
measured**: no weights are approved.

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
- A document is only known to be replaced or a draft if it says so near its top, in one of the usual ways, or if the register says so.
- Whether a passage names the right company or year is read from the words. A nickname or a translated name causes a refusal.
- Two documents that both answer can be taken for a disagreement if they measure slightly different things. The refusal shows both.
- Claim checking compares words, numbers, names and polarity. It rejects some true paraphrases.
- Instruction-like text is found by pattern, so rewording can evade it. Quoting only, and random markers around
  text for a model, are the real protection.
- The PDF reader has no OCR and does not draw the page. It holds a page if it is in doubt, also some pages that a person would accept.
- It refuses some valid files: those over a fixed amount of work, and those with a symbol font that has no map.
