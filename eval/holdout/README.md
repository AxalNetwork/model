# Guard for sealed cases

Memory must not learn from the cases that later measure a system. This module makes the file that lets memory notice
that, without showing it a case (#5). Import from `eval/holdout/index.ts`.

| Step | Where | Function |
| --- | --- | --- |
| Make the file and its receipt | On the machine that holds the sealed pack | `buildGuard` |
| Store the file, for its owner only | Outside every Git worktree | `writeGuard` |
| Open it, and check everything again | On the same machine | `openGuard` |
| Answer memory's questions | On the same machine | `holdoutService` |

`buildGuard` refuses unless all of this holds:

- the pack is the qualification split, matches its manifest, has every planned case, and the manifest is `frozen`
  with nothing outstanding;
- a reviewer of another controller signed an acceptance of exactly that manifest, after the freeze, at most 30 days ago
  and under the present policy;
- the gates are the ones that the pack was frozen under;
- nothing in it resembles the development pack, and no case or family is in the list of spent ones;
- every sealed test file has its committed text, every coding case has a solution text, and every case made from a
  real fix names a commit or an issue;
- the new file finds every case by its name and by its task, and lets an unrelated text pass.

## What is public

Only the receipt. It holds digests, counts and times: how many cases have text, a solution and a name, and of how many
only the names are guarded. It holds no salt, case id, label or sketch. The file itself stays private, because with its
salt somebody could test guesses against it.

A receipt is valid for one manifest, one candidate system, one policy version and seven days.

## How memory asks

`holdoutService` is the private side of `holdoutPort` in `src/memory`. Memory uses `boundGuard` with the scope from
`holdoutScope(manifest, candidate)`. It sends the text of a lesson and gets back `clear` or `overlap`, signed by a
reviewer and bound to the pack, its revision, the gates and the candidate. The file never leaves the private side. The
receipt is checked again for each question, so an expired guard stops answering, and then memory admits nothing.

## Limits

- Somebody who may ask often could find sealed words by trying. The host has to limit and log the questions.
- The comparison is the one of `src/memory/holdout.ts`. It misses a retelling with other subject words or in another
  language, so the reviewer of a lesson still has to look.
- `solution` and `identities` come from the owner of the pack. Only the sealed test files are bound by a digest, so a
  wrong solution text is not noticed.
- Refusals give counts and never a case.

**No guard for the real pack exists.** Its manifest is a `candidate`: nobody independent has accepted it. The tests here
use generated cases only. The cases that were once in Git are spent and cannot come back.
