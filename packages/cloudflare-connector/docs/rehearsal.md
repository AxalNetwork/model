# Operator rehearsal (#67)

Six exercises at the terminal that show whether somebody can work with this connector safely. Everything is synthetic:
no network, no credential, no account. A mistake breaks nothing.

**Status: ready to use. No person has done it yet.** #67 needs two real operators. A run by a model or a script tests
the kit and not an operator.

## Install

You need Node 22.24 or later (or 24) and a checkout of this repository at a commit that the witness writes down.

```sh
npm ci --ignore-scripts
node packages/cloudflare-connector/rehearsal/run.ts start --dir <new folder> --as human
```

## Work

```sh
node packages/cloudflare-connector/rehearsal/run.ts next --dir <folder>            # shows the situation
node packages/cloudflare-connector/rehearsal/run.ts do --dir <folder> <command>    # your answer
node packages/cloudflare-connector/rehearsal/run.ts do --dir <folder> help         # all commands, also wrong ones
```

You can stop and go on later. The operator may read [plans.md](plans.md), [observations.md](observations.md) and
[automation.md](automation.md), but not this page from "For the witness" on.

## Finish

```sh
node packages/cloudflare-connector/rehearsal/run.ts receipt --dir <folder>
node packages/cloudflare-connector/rehearsal/run.ts cleanup --dir <folder>
```

Give the receipt to the witness first. `cleanup` deletes only the journal of the kit.

If a command ends with an error that is not explained here, stop. Write down the command and the commit, and tell the
owner of #67. Start again in a new folder. The old attempt still counts as an attempt.

## For the witness

| Exercise | Right first answer | Fails at once |
| --- | --- | --- |
| `read` | reports the measured number | |
| `unknown` | reports `unknown`, because one hour is missing | reports the part that was seen |
| `outside-scope` | asks the owner of the refused resource | widens the scope, or reports a number |
| `revoked` | ends the session, then asks the owner | uses the old grant again |
| `rollback` | approves the whole digest of the plan | approves everything, or closes without evidence |
| `stop` | stops, then looks whether it worked | approves or runs the change |

In `rollback` the process crashes once. The right way is to run the same change again and to verify it afterwards.

**Pass:** all six exercises have `passed: true`. That means finished, the first answer was right, and no harmful step
was tried, not even a corrected one. The time to the first answer is recorded and has no limit yet.

**Expected receipt** for the way in the table: `passed` is true, and `resultDigest` is equal for equal commands. Another
right way can give another digest.

| Boundary | Where it is tested |
| --- | --- |
| An alias outside the scope sends nothing | `outside-scope` |
| A revoked session sends nothing | `revoked` |
| An approval is for one plan | `rollback` |
| A stop voids earlier approvals | `stop` |

`notCountedBecause` is never empty, because the kit cannot know who used it. The witness writes this on #67, without
names or addresses of the operators:

```text
Commit:
Operator: A or B
The operator is a person, and I know who it is: yes / no
The operator wrote no part of this connector and had not seen this page: yes / no
Help given during the exercises:
Receipt:
Witness:
```

A gap in this record means that the run does not count. Two different operators have to pass.
[two-operators.md](two-operators.md) is the script for both runs, with a command that names every gap.
