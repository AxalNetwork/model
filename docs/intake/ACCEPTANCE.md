# Acceptance receipts for issues #3, #9, #21 and #22

State on 27 December 2026. The work up to `a2210f8` is on `main` since `7cb4aa7`. The rows marked **new** are on [PR 121](https://github.com/AxalNetwork/model/pull/121), branch
`claude/loving-ride-v57ejx`. **All four issues stay open.**

**Met on synthetic data** means that a test in this repository shows it on invented records. No person or independent account has
reviewed any of it. Repeat it with:

```bash
npm run check
```

## [#3](https://github.com/AxalNetwork/model/issues/3): register and rights

| Requirement | State | Evidence |
|---|---|---|
| Duplicates, mismatched IDs, edits, removals, revoked rights, wrong folder, shortcuts; stable keys | Met on synthetic data | `src/intake/test/reconcile.test.ts`, `rights.test.ts`, `withdrawal.test.ts` |
| Every row has a disposition, no automatic join of unsure pairs | Met on synthetic data | `reconcile.test.ts`, `src/retrieval/test/register-scale.test.ts` with 500 and 500 rows |
| Denied, unmatched and withdrawn files are never opened or hashed | Met on synthetic data | `export.test.ts`, with a reader that counts every access |
| Rights asked again before and during each read; no way out of the folder by link, swap or size | Met on synthetic data | `export.test.ts` |
| Mass removal suspends sources and deletes nothing; explicit withdrawals go first | Met on synthetic data | `src/retrieval/test/sync.test.ts` |
| Interrupted, partial and repeated imports | Met on synthetic data | `sync.test.ts` |
| Small import from register to answers in six fields of venture work, with a copy, a denied file, a lapsed permission and a row without evidence (**new**) | Met on synthetic data | `src/retrieval/test/rehearsal.test.ts` |
| New revision, successor and withdrawal reach answers, cached answers and memory, also after a restart (**new**) | Met on synthetic data | `rehearsal.test.ts` |
| Counts of what is ready and why the rest is not; a file that was rightly not opened shows the missing right (**new**) | Met on synthetic data | `readiness` in `src/intake/readiness.ts`. Owners are **not in the register** |
| Change report between two imports: new, edited, renamed, moved, deleted, withdrawn, released (**new**) | Met on synthetic data | `src/intake/test/changes.test.ts`, `sync.test.ts` |
| A claim that swaps, widens or half-quotes its source is refused (**new**) | Met on synthetic data: 0 of 104 unseen false claims pass. True claims reworded freely are refused too | `src/retrieval/test/relation.test.ts`, [#132](https://github.com/AxalNetwork/model/issues/132) |
| A kept answer is used again only with the same code graph; a wrong, unreadable or replaced graph is refused, cold and warm (**new**) | Met on synthetic data | `src/retrieval/test/graph-cache.test.ts`, [#149](https://github.com/AxalNetwork/model/issues/149) |
| Replaced documents and drafts are not quoted, however their notice is worded (**new**) | **Partly met**: no draft and fewer replaced documents are quoted on the spent sets. On an unseen list of 75 notices 28 are recognized (9 before), with 1 false alarm in 65 | `src/retrieval/test/standing.test.ts`, [RETRIEVAL](RETRIEVAL.md#replaced-documents-and-drafts), [#9](https://github.com/AxalNetwork/model/issues/9) |
| No retrieval across projects, not even as a place to look (**new**) | Met on synthetic data | `src/retrieval/test/venture.test.ts` |
| Live register read by this code | **Unavailable** | No access to Drive here. The 500, 500, 400 and 100 come from an earlier inspection |
| The 100 unmatched pairs, and rights for each document | **Open** | Needs reviewers |
| An independent reviewer traces allowed records to both sources | **Open** | Needs a reviewer |

## [#9](https://github.com/AxalNetwork/model/issues/9): retrieval

| Requirement | State | Evidence |
|---|---|---|
| Contradiction, irrelevant citation, injection, empty rights, concurrent revocation, offline restart, two sources | Met on synthetic data | `src/retrieval/test/end-to-end.test.ts`, `guards.test.ts`, `check.test.ts`, `withdrawal.test.ts` |
| Index only in a private folder; rights checked before the index is made | Met on synthetic data | `src/retrieval/test/cli.test.ts` |
| Kept answers have a limit in number and in bytes (**new**) | Met on synthetic data | `src/retrieval/test/answer-budget.test.ts`, [SCALE](SCALE.md) |
| Search with bounded memory returns what the exact search returned (**new**) | Met on synthetic data | `src/retrieval/test/scale.test.ts`, [SCALE](SCALE.md) |
| Models only from a list pinned by the host, and only while their approval lasts | Met on synthetic data | `cli.test.ts`. With the real `LocalModels` in [PR 87](https://github.com/AxalNetwork/model/pull/87) |
| Coverage over all questions beside support over given citations | Met | `citationCoverage` in `src/retrieval/evaluate.ts` |
| 98% recall in 5 | **Not met**: 108/128 (84%) | Frozen set of 25 December, now spent |
| 98% supported citations | **Not met**: 42/65 (65%) | The same set |
| Coverage of 98% | **Not met**: at most 42/128 (33%) | The same set, worked out from the figures above |
| No answer from replaced documents, drafts, another company, year or quarter, or where documents disagree (**new**) | Met on synthetic data | `standing.test.ts`, `venture.test.ts` |
| Venture questions, set D, first sight (**new**) | **Not met**: 27/31 quotations hold (87%), 27/70 answered (39%), 36/40 refused (90%), passage in 5 for 56/70 (80%) | [RETRIEVAL](RETRIEVAL.md#venture-documents). Invented text, no human reviewer |
| A better method for documents than the default (**new**) | **Not shown**: 29/70 against 27/70 on set D, 9 questions better and 8 worse | The same section. The default stays |
| A second look puts the right passage first 10 points more often on unseen questions (**new**) | **Not met**: 143 against 134 of 192, 4.7 points. Support and refusals did not fall. It stays off. A local model: `NOT_RUN` | `src/retrieval/test/rerank.test.ts`, [RETRIEVAL](RETRIEVAL.md#a-second-look-at-the-first-passages), [#215](https://github.com/AxalNetwork/model/issues/215) |
| Interface for a local model that compares meaning, with the word rules as fallback (**new**) | Met on synthetic data. **No model approved** | `meaning.test.ts`, `cli.test.ts` |
| Code questions, development set (**new**) | **Not met**: 61/97 citations (63%), 54/166 answered, 38/44 refused | Unchanged from before. Not a qualification |
| Every failed question is explained by stage, and a comparison whose rights changed midway does not count (**new**) | Met on synthetic data. No real model was measured | `src/retrieval/test/stages.test.ts`, [#134](https://github.com/AxalNetwork/model/issues/134) |
| A fresh independent set | **Open** | Needs other authors and a reviewer |
| Embedding, reranking and judging models compared | **Unavailable** | No approved weights. Interfaces and stand-ins only |

### Claims and contradictions, 28 December 2026

All on synthetic, published sets that the rules were made with. No model was run, and nobody else has reviewed it.

| Criterion | State | Evidence |
|---|---|---|
| A comment, a message or disabled code is not taken for what the program does; an actor is not swapped for another | Met on synthetic data | `source-text.test.ts`, `relation.test.ts`, [#132](https://github.com/AxalNetwork/model/issues/132) |
| Amounts are compared by kind, unit, period, stage and what they are of; order changes nothing; work is bounded | Met on synthetic data. Pairs shown without reason fall from 21 to 4 on sets A to F | `quantity.test.ts`, `twins.test.ts`, [#221](https://github.com/AxalNetwork/model/issues/221) |
| More real contradictions are shown | **Not met**: still 10 of 23, and still 4 of 9 in research | [RETRIEVAL](RETRIEVAL.md#which-amounts-contradict-each-other), [#221](https://github.com/AxalNetwork/model/issues/221) |
| Questions in everyday words are answered | **Not met**: 10 of 117 on sets A to D. The order `stated` answers more, and stays off | [#215](https://github.com/AxalNetwork/model/issues/215) |
| Each part of a question is answered or named as open | Met on joined questions only. Off unless called | `parts.test.ts`, [#134](https://github.com/AxalNetwork/model/issues/134) |
| An approval that begins, ends or is withdrawn is noticed by a kept answer | Met on synthetic data | `retrieval.test.ts`, [#152](https://github.com/AxalNetwork/model/issues/152) |
| Quality holds in a large archive | **Not met**: 98 right answers fall to 80 among 10,000 near copies, and 16 wrong ones rise to 26 | [SCALE](SCALE.md#among-thousands-of-near-copies) |

## [#21](https://github.com/AxalNetwork/model/issues/21): memory

| Requirement | State | Evidence |
|---|---|---|
| Self-promotion, holdout import, conflicting fixes, updated dependency, withdrawn source, expired cache, poisoned summary, restore | Met on synthetic data | `src/memory/test/experience.test.ts`, `guards.test.ts`, `generations.test.ts`, `stores.test.ts` |
| Forged or missing signature, same controller, withdrawn key, review or decision, missing rights, stale symbol | Met on synthetic data, with the real policy engine | `signed.test.ts` |
| Holdout guard missing, silent, unsigned, stale, or about another set, policy or candidate | Met on synthetic data | `holdout-port.test.ts` |
| All of it wired together | Met on synthetic data | `signedMemory`, in `holdout-port.test.ts` |
| Whoever wrote a lesson or its change cannot admit it, or settle a conflict about it, through another account of the same controller; a controller that changes later; a missing entry (**new**) | Met on synthetic data, with the real policy engine | `signed.test.ts` |
| Whoever built a generation cannot approve it through another account of the same controller, now or later; an unknown builder is refused (**new**) | Met on synthetic data, with the real policy engine | `signed.test.ts` |
| After a restart: rights that ran out by themselves, reverted fix, replaced decision, symbol of an older graph (**new**) | Met on synthetic data | `signed.test.ts` |
| Reverted, rejected or unmerged change, replaced decision, replaced or missing document (**new**) | Met on synthetic data | `code-state.test.ts`, `experience.test.ts` |
| The host can name each holdout question before it is asked (**new**) | Met on synthetic data | `holdoutQuestion`, in `holdout-port.test.ts` |
| The integration test uses the new `Trust` | Done by Session 01 in [PR 79](https://github.com/AxalNetwork/model/pull/79) | `test/integration/knowledge.test.ts` there |
| The keeper of the sealed set runs `holdoutPort` | Built by Session 06 as `holdoutService` in [PR 85](https://github.com/AxalNetwork/model/pull/85). **No real guard yet** | Nobody independent has accepted the pack |
| A real lesson | **None admitted** | Needs an independent reviewer, a guard and current rights |

## [#22](https://github.com/AxalNetwork/model/issues/22): parallel research

| Requirement | State | Evidence |
|---|---|---|
| Stale results, repeats, contradictions, timeout, exhausted budget; readers cannot change the plan | Met on synthetic data | `src/research/test/research.test.ts`, `reviewed.test.ts` |
| One reader against two or three, with equal pins and total budget | Met | `bench.test.ts` |
| Denied reader, duplicates, lost claim, exhausted budget, cancellation | Met on synthetic data | `bench.test.ts` |
| Interval over tasks, and wins and losses for each question | Met | `compare.test.ts` |
| At least 30 paired tasks with a real model | **Unavailable** | No approved model. Runs without one are in [RESEARCH](RESEARCH.md#comparison) |
| Review time by real reviewers | **Unavailable** | |
| Matched run on 27 December (**new**), without a model | No difference: 89/204 against 89/204 with two readers, 92/208 against 92/208 with three. 0 wins and 0 losses | [RESEARCH](RESEARCH.md#comparison) |
| Contradictions, repeated work and completeness on 208 questions about invented ventures (**new**), without a model | No difference between one reader and two: 49/108 and 54/100 right, 3/6 and 1/3 contradictions shown | `src/research/test/venture.test.ts`, [RESEARCH](RESEARCH.md#contradictions-repeated-work-and-completeness) |
| A search that refuses because sources contradict each other shows in the result and goes to a person (**new**) | Met on synthetic data | `venture.test.ts` |
| Default | **One reader** | The gate returned `keep_one` |
