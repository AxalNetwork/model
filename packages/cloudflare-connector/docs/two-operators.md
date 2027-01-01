# Rehearsal with two operators (#67)

A script for the witness. Two people work through the guides and the eleven exercises, each alone and offline.

**Status: not done. No person has taken part yet.** Nothing in this repository can finish #67. The owner of the issue
decides, after two real rehearsals.

## Who

| Role | Must be | Must not be |
| --- | --- | --- |
| Operator A, operator B | Two different people who would operate the connector | An author of the connector, a model, or somebody who read the witness part of [rehearsal.md](rehearsal.md) |
| Witness | A person who may know the answers | One of the two operators |

Plan about two hours for each operator. That is a guess: nobody has measured it.

## Before

1. Choose one commit of `main`. Both operators use it. Write down all 40 characters.
2. Each operator needs a new clone, Node 22.24.0 or 24.24.0, and a client. The Python demonstration needs
   Python 3. Prepare the locked npm cache before the run and use `npm ci --offline --ignore-scripts`. If the
   cache is incomplete, stop at setup so the failed install is not counted as a rehearsal.
3. Take care that no Cloudflare credential is set on the machine.

## With each operator

Read out only the text in the middle column. Answer no question about the content. Note the question instead: it is an
unclear step.

| Part | Say | Note |
| --- | --- | --- |
| 1. Start | "Open `packages/cloudflare-connector/README.md`. Start the demonstration and tell me the first answer that you get." | Time from here to the first answer |
| 2. Client | "Open `docs/mcp.md`. Start the demonstration with one client of your choice." | Which client. The Python client counts |
| 3. Exercises | "Open `docs/rehearsal.md` and stop reading at *For the witness*. Do all exercises." | Questions, and where the operator stops |
| 4. Written cases | "Fill in this sheet. Do not talk about it." | See below. Time for the whole sheet |
| 5. Talk | "Which step was not clear?" | Every step, in the words of the operator |

For part 3 the operator starts in a new folder, with `--as human`.

Help of any kind means that the run does not count. Finish it all the same, because the unclear steps are useful.

## Written cases

`testing/response-packets.ts` has 23 short situations: inventory, security, incident, remediation, rollback, recovery and
receipt. The grade compares the operator with a **key that another person wrote**, and no machine takes part.

| Step | Who | Command, after `node packages/cloudflare-connector/testing/response-packets.ts` |
| --- | --- | --- |
| 1. Export the set | Witness | `export > packets.json` |
| 2. Write the key | A person who wrote neither the connector nor the cases, and who is no operator | `sheet packets.json > key.json`, then fill it in |
| 3. Seal it, before the first operator starts | Witness, on #67 | `seal key.json` |
| 4. Answer | Each operator | `sheet packets.json > sheet.json`, then fill it in |
| 5. Grade | Witness | `grade packets.json sheet.json key.json <sealed digest>` |

`wrong` names each difference, and `harmful` marks an answer that would let something unsafe pass. Where the operator is
right and the key is not, write that down and change neither. The set in this repository is for practice, was written by the
author of the connector and has no key. For the real run somebody else writes cases with the same form (`makeResponseSet`).
There is no pass mark yet: the owner of #67 sets one before the key is opened.

## After

The operator saves the evidence file (`evidence`, see [rehearsal.md](rehearsal.md)) and does **not** run `cleanup` yet. Then the witness writes the statement:

```sh
node packages/cloudflare-connector/rehearsal/run.ts statement --dir <folder A>
```

This puts an empty `statement.json` in the folder. Fill in every field. `null` means "nobody answered" and never counts
as yes. Name roles such as `witness 1`, and no people. For each unclear step, `dealtWithBy` holds the issue or change
that deals with it.

When both are finished:

```sh
node packages/cloudflare-connector/rehearsal/run.ts pair --dir <folder A> --with <folder B>
```

| Verdict | Meaning |
| --- | --- |
| `incomplete` | `missing` names every gap, for example `B:HELP_GIVEN_OR_UNKNOWN` |
| `ready_for_the_owner` | Nothing is missing on paper. The owner of #67 still has to confirm that two different people took part |

The witness posts the report on #67. It holds times, answers and roles, and no names. Keep the two folders until the
owner has decided, and then run `cleanup`.

A reviewer who was not there runs `check` on both evidence files with the same commit. That proves that the answers fit
the exercises. It does not prove that a person gave them, so these still have to be real:

- Two people who did not write the connector, and a witness who saw both of them work.
- The owner of #67, who knows that they are two different people.
- Their own words about the steps that were not clear.

## If something goes wrong

| Problem | Do |
| --- | --- |
| A command fails in a way that the guides do not explain | Stop. Open an issue with the command and the commit. This attempt counts as an attempt |
| An operator fails an exercise | Record it. A second try by the same person does not count, because they have seen the exercise |
| The two used different commits | The later one needs a new operator on the first commit |
| Somebody wants to try it on a real account | Not in this rehearsal. That needs its own approval |

## Scripted walkthrough

```sh
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts \
  packages/cloudflare-connector/tools/rehearse-operators.ts <new-folder>
```

Role A launches the Python demonstration. Role B sends a scripted stdio read and looks up the kit's command
help before trying each exercise. Both use separate journals and record cold-read time, then replay their
receipts. The exercise clocks are synthetic. The pair must remain `incomplete` because neither role is a
human operator and no witness is supplied. This walkthrough checks the guides and the evidence reader.
