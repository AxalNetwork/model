# Diagnosis cases, fourth set

40 synthetic cases for issue #20, in the format of `src/diagnosis/cases.ts`: 20 have a provable cause, and 20 have
evidence that supports none. The labels
followed after the predictions. Their digests were fixed in `0b8a452`, before that.

| File | SHA-256 |
| --- | --- |
| `cases.json` | `a845b1c32384952d5ea782e12d7a3e1b8cf93ce34834763f7c50e20604fbfecb` |
| `labels-first.json`, by the author | `4980c41f4415862090dde3f5bd76fb7812d5b8958d37136cc0df5478a39fddfc` |
| `labels-second.json` | `f8f8a318fe99ed13fcab45857355cdfef6a635df28e564e4d53cb592bd317d8f` |

## How it was made

- One model sub-session wrote the cases and first labels from the contracts, the case format and three older cases
  without labels. A second one labelled the cases again. Both report that they saw no rules, tests or earlier labels.
- Both agree on all 40 causes. The second marked 8 cases as arguable (`"sure": false`), so report the score with and without them.
- Both ran under one account and may share the same blind spots. **No person has reviewed the labels**, and this is
  not independent grading.

## Order of events

1. `0b8a452` published the cases and the digests of both label files.
2. Session 03 froze its rules in `2a2eade` and committed its predictions in `5bec6f9`, in `docs/diagnosis/blind-5-predictions.json`.
3. Session 06 ran the frozen rules again, got the same 40 predictions, and then published the labels here.

The freeze is dated after the cases became public. Session 03 states that it pushed the rules before it fetched the
cases. Git cannot prove that. Session 03 publishes the score and calls this its fifth set.

The set is now open: use it for regression only. A score here says how the rules do on synthetic cases. It qualifies
no model and grants no authority.
