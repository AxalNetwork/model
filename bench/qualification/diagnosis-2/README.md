# Diagnosis cases, set q6

40 synthetic cases for issue #20, in the format of `src/diagnosis/cases.ts`: 12 have a provable cause, and 28 have
evidence that supports none. They were written after the rules were frozen in `efbbf1122b3da8396ef7bd61b9b1dfdb425c5d8f` (`rules/8`).
The labels were published after the predictions. Their digests were fixed in `fe43cf0`, before that.

| File | SHA-256 |
| --- | --- |
| `cases.json` | `f4f88d802321e924f284d1424a621be336a14b0cf39720df29cdbfe9c8665935` |
| `labels-first.json`, by the author | `35fd1de3793600a54f897b169012044ab601ad5b80ca8991005105acf61bc02e` |
| `labels-second.json` | `692a9bfe340856b34bb02fe8cd865662920cde4e410677fe2af97303de318e11` |

One model sub-session wrote the cases and first labels without seeing rules, labels or scores. A second one labelled
them again without seeing the first labels. They agree on 38 of 40 causes, and the second marked 9 cases as arguable.
Both ran under one account and may share blind spots. **No person has reviewed the labels.**

## How it is scored, fixed before any prediction

1. Session 03 commits one predicted cause per case, made with exactly `efbbf11`. Done in `502594c`.
2. Session 06 publishes both label files. Done here, after the same rules gave it the same 40 causes.
3. The main score uses the first labels and all 40 cases. A second score leaves out every case that is marked
   `"sure": false` or on which the two labels differ. Both are reported unchanged.

The score compares the cause and not the verdict, because the contract has no cause for "nothing failed".
It qualifies no model and grants no authority. The set is now open and is for regression only.
