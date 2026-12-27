# Guard for sealed cases

Memory must not learn from the cases that later measure a system. This module makes the file that lets memory notice
that, without showing it a case (#5). Import from `eval/holdout/index.ts`.

| Step | Where | Function |
| --- | --- | --- |
| Make the file and its receipt | On the machine that holds the sealed pack | `buildGuard` |
| Store the file, for its owner only | Outside every Git worktree | `writeGuard` |
| Open it, and check everything again | On the same machine | `openGuard` |
| Answer memory's questions | On the same machine | `holdoutService` with a `HoldoutLedger` |
| Check that a new set may be opened | Anywhere | `protocolIssues`, see [a fresh set](FRESH-HOLDOUT.md) |

`buildGuard` refuses unless all of this holds:

- the pack is the qualification split, matches its manifest, has every planned case, and the manifest is `frozen`
  with nothing outstanding;
- a reviewer of another controller signed an acceptance of exactly that manifest, after the freeze, at most 30 days ago
  and under the present policy;
- the gates are the ones that the pack was frozen under;
- nothing in it resembles the development pack, and no case or family is in the list of spent ones;
- no case repeats a text of this repository, or of `readable`. More than 30 % of the groups of eight words in a task is a repeat;
- a reviewer of another controller than the author signed one commitment to all solutions and names, after comparing them with
  the source (`evidenceStatement`). A text that changed since then is `EVIDENCE_CHANGED`;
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

## A bounded oracle

Every answer gives away one bit about the sealed cases. So `holdoutService` answers only with a ledger on the private side:

- **Permission.** An approver signs a `HoldoutTicket` for one pack, revision, policy, candidate, staged lesson and exact question. It is
  valid for at most one hour and for one answer. The host puts it in with `authorize`. Memory itself gets only `check`.
- **Separation.** Neither the approver nor the reviewer who signs the answer may have the controller of the requester. This is checked
  when the ticket comes in and when it is used.
- **Repeats.** The same question again needs a new ticket, because an old answer must not stand for a new check. It costs nothing,
  because it tells nothing new.
- **Budget.** `HOLDOUT_LIMITS`: 200 different questions for a candidate and 1000 for a pack. The limits are written into the ledger
  when it is made, and it opens with no others.
- **Probing.** A variant of a refused text is refused without an answer (`PROBING`), and so is another question for the same
  lesson (`LESSON_CHANGED`). After five overlaps the controller gets no more answers (`REQUESTER_LOCKED`).
- **Record.** Every permission, answer and refusal is one line in a chain, without texts. Keep `head()` elsewhere: a ledger cannot show
  that its last lines are gone. The record holds verdicts, so it stays private.

A question, its cost and its record are one transaction, and the answer leaves after it. If the guard fails, nothing is used up.
Memory asks when it stages a lesson and again when it admits it, so a host needs two tickets for a lesson. `src/memory` is unchanged.

## Limits

- The limits are a decision and no measurement. 1000 questions give away at most 1000 bits, which is not nothing.
- A variant is recognised by groups of four words. A lesson retold in other words after a refusal is a new question and costs one.
- Whoever has the private file or the ledger can try without asking. They belong to the custodian alone.
- The comparison is the one of `src/memory/holdout.ts`. It misses a retelling with other subject words or in another
  language, so the reviewer of a lesson still has to look.
- The signature about solutions and names shows who compared them. It does not show that the comparison was careful.
- Only this repository and `readable` are searched for public copies. A case that stood elsewhere has to be in the list of spent ones.
- Refusals give counts and never a case.

**No guard for the real pack exists.** Its manifest is a `candidate`: nobody independent has accepted it. The tests here
use generated cases only. The cases that were once in Git are spent and cannot come back.
