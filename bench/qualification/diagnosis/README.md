# Diagnosis cases, fourth set

40 synthetic cases for issue #20, in the format of `src/diagnosis/cases.ts`: 20 have a provable cause, and 20 have
evidence that supports none. **The labels are not in Git yet.** Their digests are fixed here, so they cannot change unnoticed.

| File | SHA-256 |
| --- | --- |
| `cases.json` | `a845b1c32384952d5ea782e12d7a3e1b8cf93ce34834763f7c50e20604fbfecb` |
| First labels, by the author | `4980c41f4415862090dde3f5bd76fb7812d5b8958d37136cc0df5478a39fddfc` |
| Second labels | `f8f8a318fe99ed13fcab45857355cdfef6a635df28e564e4d53cb592bd317d8f` |

## How it was made

- One model sub-session wrote the cases and first labels from the contracts, the case format and three older cases
  without labels. A second one labelled the cases again. Both report that they saw no rules, tests or earlier labels.
- Both agree on all 40 causes. The second marked 8 cases as arguable, so report the score with and without them.
- Both ran under one account and may share the same blind spots. **No person has reviewed the labels**, and this is
  not independent grading.

## How to score it

1. Session 03 freezes the rules in a commit before opening `cases.json`.
2. Session 03 commits one predicted cause for each case.
3. Session 06 publishes both label files, and anybody can check the digests.
4. The first score is reported unchanged. After that the set is a regression set and no longer blind.

A score here says how the rules do on synthetic cases. It qualifies no model and grants no authority.
