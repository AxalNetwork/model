# Handoff for issues #3, #9, #21 and #22

State on 27 December 2026. All four issues stay open. The code is on `main` through [55](https://github.com/AxalNetwork/model/pull/55)
and [80](https://github.com/AxalNetwork/model/pull/80). The rules for venture documents, change reports and the newer checks in memory are on
`claude/loving-ride-v57ejx` in [PR 121](https://github.com/AxalNetwork/model/pull/121). It waits for a small change by Session 06
([comment](https://github.com/AxalNetwork/model/issues/23#issuecomment-8119515878)). No independent review is recorded.

What is proven and what is not, criterion by criterion: [ACCEPTANCE](ACCEPTANCE.md).

Guides: [README](README.md) for the register, [RETRIEVAL](RETRIEVAL.md), [MEMORY](MEMORY.md), [RESEARCH](RESEARCH.md),
[INTERFACE](INTERFACE.md) for other sessions, and the [RUNBOOK](RUNBOOK.md) for daily use.

## What each issue still needs

| Issue | Done | Open |
|---|---|---|
| [#3](https://github.com/AxalNetwork/model/issues/3) register | Reconciliation, rights, withdrawals and a resumable import that opens approved files only. The counts reported in the issue are reproduced on invented rows | This code has not read the real register. The 100 pairs need a reviewer. Rights decisions for each document |
| [#9](https://github.com/AxalNetwork/model/issues/9) retrieval | Structure-aware search, comparison command, the stage at which each question fails, answer checking, interface for a local writer | On code 84% recall and 65% citation support, on invented venture documents 86% support and 37% answered. Not 98%. No model compared. No Drive document indexed |
| [#21](https://github.com/AxalNetwork/model/issues/21) memory | `signedMemory` with real signatures, current rights and a signed answer from the sealed set | No real lesson. An independent person has to accept the sealed pack before a guard exists, and a reviewer has to sign |
| [#22](https://github.com/AxalNetwork/model/issues/22) research | Benchmark for one reader against two or three, run on real questions without a model | A run with an approved local model and real review times |

## How far to trust this

Three reviews by other sessions, up to pull request 55, reproduced 16, 23 and 12 defects. They are fixed, except one that is a
documented limit. On the newer branch a separate agent of the same session reproduced 17 more. They are fixed too, except two
documented limits: long code lines and invented adverbs. A second agent then found nine faults in those fixes, which are
fixed as well. The last fixes have only been checked with that agent's
reproductions and on the development questions. All sessions ran under one account, so none of this is
independent review.

On 26 December another agent of the same session looked at that day's additions and reproduced 12 more defects. Among them:
a withdrawal during writing could still show the old quotes, one export file could stand for two sources, and a claim could
change "14 days" into "14 hours". All 12 are fixed, each with a test. Nobody outside this session has looked at the fixes.

Known limits: who admits a lesson is compared with its writers by account only, while the reviewer has to be under other
control. A right that ends by date during a benchmark of
readers is not noticed as a change. A comparison of searches does notice it. The note about a missing file means that the
reader of the answer cannot see such a file, so it can be wrong if the file is in another scope.

## Next steps

Since 28 December 2026, on `claude/keen-davinci-3w40s3-claims` and `-copies`, which rests on [PR 235](https://github.com/AxalNetwork/model/pull/235):

- **For Session 02's callers:** `ask` is the entry for one question and `askParts` for several. `judge`, `conflictBetween` and `askedTwin` are the rules inside. See [INTERFACE](INTERFACE.md). Pin the commit, and expect `POLICY` to be `ask/9`.
- **Most useful next:** find the right passage among many like it. In a crowd it is lost before ranking. `spread` finds more of them and is off until it is measured on unseen questions ([SCALE](SCALE.md#a-few-of-each-form)).
- **Then:** questions in everyday words, still 10 of 117. Rules have not moved this. The [replay and approved host procedure](SEMANTIC-REPLAY.md) cover lexical, embedding, hybrid and reranking candidates with the same evidence gates.

1. Connect Drive or export the register, then work through section 7 of the [RUNBOOK](RUNBOOK.md#7-before-real-use-checks-that-still-need-the-real-thing).
2. Approve weights for one reranking model, then follow the list under
   [Comparing searches fairly](RETRIEVAL.md#comparing-searches-fairly). In everyday words the right passage is found and then not put first,
   so a reranker comes before an embedder.
3. Write a new frozen question set, with a person reviewing it. All earlier sets are spent, and so are the venture sets A to F.
