# What the first real measurement needs

**State on 27 December 2026: 0 of 15 kinds of work have a real result, and 0 models are qualified.** Everything that has run so far used scripts.

## Inputs, in the order they are needed

| # | Input | Exact content | Who gives it | Exists |
| --- | --- | --- | --- | --- |
| 1 | Candidate | Repository, revision, and name, size and digest of each file. Runtime with version and build | Engineering | No |
| 2 | Rights | A decision about commercial use of exactly these files, with id, evidence and end date | A person with authority over licences | No |
| 3 | Machine | Permission for the run, class from `bench/hardware/tiers.json`, runtime installed | The owner of the machine | No |
| 4 | Sealed set | A new pack with accepted manifest, see [FRESH-HOLDOUT.md](../../eval/holdout/FRESH-HOLDOUT.md) | Author, keeper and reviewer with different controllers | No |
| 5 | Gates | `eval/spec/gates.json` and its revision, unchanged from before the run until after it | Frozen in the repository | Yes |
| 6 | Directory | Public keys, roles and controllers of all who sign | The operator | No |
| 7 | Run | Benchmark report, trials, evaluation report and scorecard | The producer | No |
| 8 | `meta.json` | `asOf`, `resultId`, `specialty`, `runtime`, `hardwareTier`, `packDigest`, `measuredAt`, `expiresAt`, `producedBy`, `controller`, `rights` | The producer | No |
| 9 | Review | `ResultReview` about `resultDigest(result)`, signed with purpose `review`, after the run | Role `review`, with another controller | No |
| 10 | Decision | `QualificationDecision` for this model, work, machine and period, signed with purpose `decision`, after the review | A person with role `approve`, with another controller | No |

After step 8 the result can be `measured`, after step 9 `reviewed` and after step 10 `qualified`. Even then the report permits nothing. Somebody
registers the model and its qualification in the gateway on purpose, and the gateway checks each request itself.

A session of the same account as the producer cannot take steps 4, 9 or 10.

## Acceptance packet for #103

Tests are in `bench/qualification/test/`. All of them use synthetic data.

| Rule | Test |
| --- | --- |
| An empty file gives an empty page and names the next evidence | `readiness.test.ts`: the published file is empty |
| Review and decision for exactly this use | a result counts only after a review |
| Withdrawn, expired, failed, contaminated, spent, changed, incomplete | each thing that is wrong with a result |
| The same run twice, in any order | one run listed twice counts for neither |
| A pass after a failure on the same set | a pass after a failure on the same sealed set |
| Synthetic results outside tests | a synthetic pass is visible in a test and nowhere else |
| Card, report and trials belong together | a reference needs a card, a report and trials |
| Private drafts stay out of Git | a draft cannot be put where Git would see it |
| Signature, purpose, project and person | `authority.test.ts`: a signed review, a signature of another purpose |
| Roles and controllers from the directory | the directory decides about roles and controllers |
| Statements that were dated back or revoked | a statement that was dated back |
| A rejection wins | a rejection wins over any number |
| The report changes no permission | a report that says qualified changes neither the registry |

**Not shown:** no person has checked this list, and no real signature or real result has gone through it.
