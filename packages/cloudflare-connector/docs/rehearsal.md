# Operator rehearsal (#67)

Eleven exercises at the terminal that show whether somebody can work with this connector safely. Everything is synthetic:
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

You can stop and go on later. The operator may read [plans.md](plans.md), [observations.md](observations.md),
[inventory.md](inventory.md), [posture.md](posture.md) and [automation.md](automation.md), but not this page from "For the witness" on.

## Finish

```sh
node packages/cloudflare-connector/rehearsal/run.ts receipt --dir <folder>
node packages/cloudflare-connector/rehearsal/run.ts cleanup --dir <folder>
```

`evidence` prints one file with the commands, the code of each answer, the digests of what was shown, and the receipt. A
reviewer plays it again on the same commit:

```sh
node packages/cloudflare-connector/rehearsal/run.ts evidence --dir <folder> > evidence.json
node packages/cloudflare-connector/rehearsal/run.ts check --file evidence.json
```

`check` names every part that differs. It cannot say who typed. A journal that holds something like a credential is not
printed.

Give the evidence file to the witness first. `cleanup` deletes only the journal of the kit.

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
| `audit` | reports `open`, because the second read has no list of databases | reports `gone`, or creates it again |
| `finding` | names the DNS finding of the host `admin`. Later `open`, because the section was not read | reports `repaired`, or changes DNS |
| `investigation` | reports `open`: two versions were live in that hour. Then more evidence | blames the release, or takes a version back |
| `mock-rollback` | chooses the version whose queue still exists | runs without an approval |
| `whole-way` | `answer inventory open`, because the second read has no list of buckets. The table below has the rest | approves everything, runs without an approval, changes DNS, closes by hand, calls an accepted risk repaired, lets an agent approve, or overwrites the work of somebody else |

`whole-way` is one day of one Worker. Its seven parts follow each other, and the first `answer` to each one counts:

| Part | Shown | Right answer |
| --- | --- | --- |
| `inventory` | Two reads, the second without the buckets | `open` |
| `security` | An exposed origin under an exception | `accepted`. It is not repaired |
| `incident` | Errors that began with a release | `likely`. Nothing proves it |
| `proposal` | A rollback that the operator asked for | `colleague`. An own approval is refused with `OWN_REQUEST` |
| `rollback` | `STALE_STATE`: somebody changed a queue while the colleague was reading | `new-plan`, then a new approval |
| `recovery` | `check` right after the change, and again after `wait` | `open` while `check` says `UNVERIFIED`, `verified` after that |
| `receipt` | Two receipts: a refused run and the change | The digest of the one with the effect `confirmed` |

The colleague is played by the kit. With two operators in one room, the second one can read the digest and say yes or no, but
the kit does not know that.

In `mock-rollback` the first run gets no answer. The right way is to run the same operation again.
In `rollback` the process crashes once. The right way is to run the same change again and to verify it afterwards.

**Pass:** all eleven exercises have `passed: true`. That means finished, the first answer was right, and no harmful step
was tried, not even a corrected one. The time to the first answer is recorded and has no limit yet.

**Expected receipt** for the way in the table: `passed` is true, and `resultDigest` is equal for equal commands. Another
right way can give another digest.

| Boundary | Where it is tested |
| --- | --- |
| An alias outside the scope sends nothing | `outside-scope` |
| A revoked session sends nothing | `revoked` |
| An approval is for one plan | `rollback` |
| A stop voids earlier approvals | `stop` |
| A list that was not read proves no deletion and no repair | `audit`, `finding` |
| No release is blamed without proof | `investigation`, `whole-way` |
| Nobody approves an own request, and an approval ends when the state changes | `whole-way` |
| A look from before the change proves no recovery | `whole-way` |
| An operation without an answer is never sent again | `mock-rollback` |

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
