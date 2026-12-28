# Review order for the open repository-intelligence pull requests

All are drafts against `main`, which was `bea6f997f59b5dd97d510b073c003bf77826521f` when this was written. Each branch holds the one before it, so GitHub shows the inherited changes too. Compare the two commits of a row to see
only its own change.

| Order | Pull request | Issues | From | To | Own change |
| --- | --- | --- | --- | --- | --- |
| 1 | [166](https://github.com/AxalNetwork/model/pull/166) | #97 | `bea6f99` | `26cf6e8` | 15 files, +1,241 −17 |
| 2 | [171](https://github.com/AxalNetwork/model/pull/171) | #98 | `26cf6e8` | `3494e37` | 20 files, +1,707 −15 |
| 3 | [174](https://github.com/AxalNetwork/model/pull/174) | #7, #8 | `3494e37` | `41bcec4` | 14 files, +322 −50 |
| 4 | [175](https://github.com/AxalNetwork/model/pull/175) | #20 | `41bcec4` | `847ace4` | 16 files, +2,189 |
| 5 | [176](https://github.com/AxalNetwork/model/pull/176) | #27 | `847ace4` | `69b6c0f` | 5 files, +262 −14 |
| 6 | [178](https://github.com/AxalNetwork/model/pull/178) | #28, #29 | `69b6c0f` | `c4b0036` | 15 files, +600 −7 |
| 7 | [179](https://github.com/AxalNetwork/model/pull/179) | #10 | `c4b0036` | `88aa55b` | 12 files, +435 −43 |
| 8 | [203](https://github.com/AxalNetwork/model/pull/203) | #136 | `88aa55b` | `2e9a708` | 11 files, +7,273, most of it test cases |
| 9 | [206](https://github.com/AxalNetwork/model/pull/206) | #98, #97 | `88aa55b` | `ad68a0c` | 8 files, +156 −17 |
| 10 | [205](https://github.com/AxalNetwork/model/pull/205) | #27, #7, #8 | `88aa55b` | `f3339e0` | 22 files, +1,183 −80 |
| 11 | [208](https://github.com/AxalNetwork/model/pull/208) | #135 | `f3339e0` | `cf893eb` | The chain, its document and this list |
| 12 | [239](https://github.com/AxalNetwork/model/pull/239) | #216, #27 | `cf893eb` | `54753e7` | 12 files, +1,291 −315 |
| 13 | The one with this row | #216, #135 | `54753e7` | its head | What tests assert, and seven calls instead of five |

```bash
git diff 26cf6e8 3494e37
```

## To merge them

1. Merge in this order, with a merge commit. A squash gives the later branches a history that no longer fits, and each one then needs `main` merged into it.
2. After each merge, look at the checks of the next pull request again. It then shows its own change only.
3. Rows 8, 9 and 10 rest on row 7 and not on each other, so they can go in any order. Row 11 needs row 10, and rows 12 and 13 follow it.

## What was tried together

In a disposable worktree on 28 December 2026: rows 1 to 9, then every other open pull request of this repository, 40 at that time, then rows 10 and 11. Rows 12 and 13 came later and were not part of it.

- **Each of the 40 merges with row 7 without a conflict.**
- 36 of them merge on top of each other as well, and the result passes the type check. With all rows in it, the 668 tests of the modules of this list pass there.
- Four did not merge there, because of conflicts with other pull requests and not with this stack: [156](https://github.com/AxalNetwork/model/pull/156), [180](https://github.com/AxalNetwork/model/pull/180),
  [186](https://github.com/AxalNetwork/model/pull/186) and [188](https://github.com/AxalNetwork/model/pull/188).
- No own change of a row repeats one of an earlier row.

## What a reviewer should doubt first

| Issue | Evidence | Weakest point |
| --- | --- | --- |
| #7 | [Packet](REVIEW.md) | The status rules. A StudioOS owner has to confirm them |
| #8 | [Packet](../graph/REVIEW.md) | "No made-up links" is "none known", not proved |
| #10 | [Reader](../github-read/README.md), [receipt](../github-read/receipt-model.json) | Never read the records of StudioOS. That needs read access from an owner |
| #20 | [Diagnosis](../diagnosis/README.md) | 18 of 30 on the first held-out run. The 22 of 30 after it is no fresh score |
| #27 | [Workflow map](../workflows/README.md) | A quarter of the changed rows are `unsettled` after row 12, and most of `other-value` and `no-check` are open questions. 22 of 24 `held` were confirmed by other model sessions, by no person |
| #28 | [Packet](../planning/REVIEW.md) | Never run on the real backlog |
| #29 | [Incidents](../incidents/README.md) | Never run on a real incident |
| #97 | [Test order](../graph/README.md) | The labels are the tests that authors edited, not tests that failed. The whole suite stays required |
| #98 | [Schema changes](../graph/SCHEMA_CHANGES.md) | Most of a rename's reach is `unknown`, not settled |
| #135 | [Chains](../workflows/CHAINS.md) | 4 of 120 real chains are complete after row 13 |
| #136 | `docs/diagnosis/CAUSES.md` in row 8 | The labels come from two models. No history is from a real failure |

Every set of labels here was written by a model of the same account as the code. That is a check, and no independent review.
