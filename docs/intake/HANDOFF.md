# Handoff for issues #3, #9, #21 and #22

State on 26 December 2026. All four issues stay open. The code is not on `main`, and no independent review is recorded.

| Pull request | Holds |
|---|---|
| [55](https://github.com/AxalNetwork/model/pull/55) | Intake, retrieval, memory and research, on the foundation of [42](https://github.com/AxalNetwork/model/pull/42) |
| The one from `claude/loving-ride-v57ejx-knowledge`, on top of 55 | Two-step import, private storage, pinned adapters, new certainty, `signedMemory`, `holdoutPort`, specialists |

What is proven and what is not, criterion by criterion: [ACCEPTANCE](ACCEPTANCE.md).

Guides: [README](README.md) for the register, [RETRIEVAL](RETRIEVAL.md), [MEMORY](MEMORY.md), [RESEARCH](RESEARCH.md),
[INTERFACE](INTERFACE.md) for other sessions, and the [RUNBOOK](RUNBOOK.md) for daily use.

## What each issue still needs

| Issue | Done | Open |
|---|---|---|
| [#3](https://github.com/AxalNetwork/model/issues/3) register | Reconciliation, rights, withdrawals and a resumable import that opens approved files only. The counts reported in the issue are reproduced on invented rows | This code has not read the real register. The 100 pairs need a reviewer. Rights decisions for each document |
| [#9](https://github.com/AxalNetwork/model/issues/9) retrieval | Structure-aware search, comparison command, answer checking, interface for a local writer | 84% recall and 65% citation support, not 98%. No model compared. No Drive document indexed |
| [#21](https://github.com/AxalNetwork/model/issues/21) memory | `signedMemory` with real signatures, current rights and a signed answer from the sealed set | No real lesson. Session 01 has to use `signedMemory` or `signedTrust`, Session 06 has to run `holdoutPort`, and a reviewer has to sign |
| [#22](https://github.com/AxalNetwork/model/issues/22) research | Benchmark for one reader against two or three, run on real questions without a model | A run with an approved local model and real review times |

## How far to trust this

Three reviews by other sessions, up to pull request 55, reproduced 16, 23 and 12 defects. They are fixed, except one that is a
documented limit. On the newer branch a separate agent of the same session reproduced 17 more. They are fixed too, except two
documented limits: long code lines and invented adverbs. A second agent then found nine faults in those fixes, which are
fixed as well. The last fixes have only been checked with that agent's
reproductions and on the development questions. All sessions ran under one account, so none of this is
independent review. What was added on 26 December has not been reviewed by anyone else.

## Next steps

1. Connect Drive or export the register, then work through section 7 of the [RUNBOOK](RUNBOOK.md#7-before-real-use-checks-that-still-need-the-real-thing).
2. Approve weights for one embedding and one reranking model, then run `compare`. Most misses use other words than the code, so this
   is where the gain is.
3. Write a new frozen question set, with a person reviewing it. Both earlier sets are spent.
