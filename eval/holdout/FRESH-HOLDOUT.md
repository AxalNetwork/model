# How to make a fresh sealed set

A sealed set measures one frozen candidate once. This page says who does what, and in which order (#5). It names no case and no
source of a case. **No such set exists now.** The first one was in Git, so it is spent, and every labelled set in this repository
is public.

## Who

| Role | Does | Must be |
| --- | --- | --- |
| Builder | Develops the candidate | Anyone. Every other role has another controller |
| Case author | Writes prompts, labels, solutions and names of each case | Not the second labeller, not of the reviewer's controller |
| Second labeller | Labels every case again without the first labels | Neither the author nor the adjudicator |
| Adjudicator | Settles each difference in writing | A third person |
| Reviewer | Reads the whole pack, compares each solution and name with its source, signs both statements | Of another controller than the author |
| Custodian | Holds the pack, its salts, the guard and the ledger of the oracle | Has no access to the builder's work |
| Operator | Runs the candidate once in the isolated runner | Does not see labels before the report is final |

A controller is a person or an organisation, not a session. Sessions of one account have one controller, whatever they are called.
They can prepare drafts of the tools, but they cannot fill two of these roles for each other. A model may be a labeller only if it is
not the candidate, not made from it, and a person checks its labels.

## Order

1. Fix the gates, the quota of each stratum, the statistics and the rule for a stopped run. Publish their digest.
2. Take cases from work that nobody at the builder has seen, after the time boundary of the development split. Leave out every family
   that is already in a public set. The builder does not learn where they come from.
3. Label twice, compute the agreement, then adjudicate. Keep the first labels.
4. Seal: publish the manifest with commitments only. The pack stays with the custodian, outside Git, issues, chats and shared folders.
5. The reviewer signs the acceptance of the manifest and the statement about solutions and names. The custodian runs `buildGuard`.
   It refuses a pack that repeats anything in this repository. Texts from elsewhere go into `readable`.
6. Freeze the candidate: commit, models by digest, prompts, limits, retrieval index and lessons. Publish the digest.
7. While lessons are still staged, memory asks the oracle. Each question needs its own permission, and the number is fixed.
8. All roles sign the record that `protocolIssues` checks. Only an empty result opens the set.
9. The operator runs the candidate once, offline. A crash, a timeout and an abstention count as they are.
10. Publish the report with totals, intervals and each gate. No result per case goes to the builder.

After step 9 the set is a regression set for good. Another candidate, a repaired candidate and a second try need another set.

## A set for one kind of work

[SEALED-SET.md](../../docs/qualification/SEALED-SET.md) says what the author writes. The gates are a profile from
[GATES.md](../../docs/qualification/GATES.md), and the manifest is frozen with its digest. Then:

1. The custodian runs `node eval/holdout/intake.ts --inspect request.json --out private/statement.json`. It prints codes and numbers, never a case. It refuses copies inside the set and from earlier sets, public texts, another source, other gates and groups that are too small.
2. Author, custodian and reviewer sign the statement. They need three controllers, and none may be the builder's.
3. The host runs `intakeRefusals`. It sees digests, numbers and signatures only, and counts again. The statement holds for 30 days.

## What spends a case

A case is spent when anybody outside the roles could read it, also by accident and also if nobody did: in Git history, an issue, a log, a
prompt to a hosted model, a review comment or a shared folder. It is spent when a member of its family is. A changed salt, id or
wording does not make it fresh. Record each disclosure in `disclosedTo`. Do not delete the record of it.

## What stays open

The tools check signatures, order, commitments and copied text. They cannot see a conversation. Whether the people are really
independent, whether the labels are right and whether 100 cases are enough for a claim are decisions of the owner and the reviewer.

For profiles that pin critical evidence, the custodian supplies the frozen
development manifest and its matching private pack during inspection. Use the
same predeclared cutoff in both packs. Development evidence must already exist
when its manifest freezes, before or at the cutoff. Every sealed observation
must have a date after the cutoff and at or before the sealed manifest freezes.
A missing date, moved manifest, shared family, reused case, or absent comparison
blocks intake. The three independent controllers sign the statement containing
the development manifest digest and cutoff alongside the sealed commitments.
The host checks signatures made after inspection and still current when used.
The statement contains neither pack's case text or labels.
