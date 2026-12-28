# Trial runner

Shows that a defect exists, applies one exact change, and replays the same commands (#17).
Import from `src/runner/index.ts`.

```ts
const manifest = await runTrial(trialCase, change, { backend, policy, clock });
const receipt = signBody(manifest, signer); // then log.append(receipt)
```

## Order of work

1. The change is checked as text: exact base, allowed paths, protected files, the oracle itself. If this fails, nothing runs.
2. `admit` decides whether the code may run here.
3. Oracle, neighbouring tests and checks run on the base, then on the changed tree. Every step gets a fresh folder.
4. The oracle is placed over the tree after the change, so a change cannot replace its judge.

## Verdicts

| Verdict | Meaning |
| --- | --- |
| `refused` | This code may not run here |
| `scope_violation` | The change leaves its paths, or was made for another base |
| `incomplete` | Something was skipped, interrupted, missing or contradictory. Never a pass |
| `baseline_broken` | The base fails for another reason, so nothing can be concluded |
| `not_reproduced` | The oracle passes without the change |
| `unsafe_change` | Weakened test, unsafe migration, unlocked dependency or a credential |
| `not_repaired` | The oracle still fails |
| `regressed` | A neighbour or check broke, or a test disappeared |
| `repaired` | Failed before, passes after, under equal conditions |

`repaired` is a runner result. It is not a review, an approval or product CI.

## Where code may run

| Code | Requirement |
| --- | --- |
| Fixtures in this repository | Exact digest in `fixtures/repairs/approved.json`, changed only by a reviewed PR |
| Anything else, including every generated patch | An isolated backend, a probe under 15 minutes old that saw every escape fail, and a yes from Session 04's `SandboxAuthorizer` |

`NamespaceBackend` uses Linux namespaces. The old root is unmounted, and the command runs as uid 10001
without capabilities and cannot make a namespace. Kernel keys are closed to it by an empty
session keyring and a small system call filter, because namespaces do not cover them; that step needs Perl. No other
call is filtered, there is no memory limit, and it shares the host kernel. Prefer Session 04's sandbox (#16) for generated patches once it supports Python and
TypeScript, by putting it behind `ExecutionBackend`.

Up to `98cb942` this backend ran the command as root of its namespace behind `chroot`, and code could leave
it. Results that relied on its isolation before the fix are not isolated results.

Where a user may not create namespaces, as on Ubuntu 24.04, its tests are skipped. Set `AXAL_REQUIRE_SANDBOX=1`
to make them fail instead. CI does this for `test/fixtures.test.ts` only, so every test that needs a sandbox belongs in that file.

## Receipts

A manifest holds digests, exact arguments, environment names, times, exit codes, assertion ids and
resource use. It never holds output text. `ReceiptLog` signs and chains entries. Record its `head`
elsewhere, because a log cannot show that its own last lines were removed.

`usage` is sampled from `/proc` every 20 ms and is `null` where that is impossible. Use it for comparison,
not as an exact measurement.

## Canonical patch and signed replay

```ts
const patch = patchManifestOf({ files, commit }, change, candidateCommit);
const { receipt } = await attestReplay({ case, base: { files, commit }, change, challenge, project, taskId, policyVersion }, { backend, policy, clock, signer });
const refusals = verifyReplay(receipt, { case, patch, change: changeDigest(change), policyVersion, challenge, now, isolation: ['namespace', 'external'] }, { engine, authorId, taskId });
```

- `patchManifestOf` applies the change to the files of the base commit and gives the `PatchManifest` of the sandbox
  (#16). The commit id and tree id are computed from the raw commit object. Files that are not the files of that
  commit, paths that differ only in case, a file inside a file and text that is not UTF-8 are refused. It goes one way:
  a manifest holds digests and cannot become a change again.
- A `ChangeSet` cannot set a file mode. An executable file stays executable, and a new file is not executable.
- `attestReplay` runs the case again and signs what happened, also when it failed. The subject names the patch, base
  and candidate, the digest of the judge, each command, the expected and observed assertions, the policy version and
  a challenge. `candidate.sha` is null until a commit exists. `candidate.tree` is the Git tree that any commit of this
  change must have.
- `verifyReplay` is for the user of a receipt, at every use. It asks the live directory about the signer and the
  signature, and compares the content with the verifier's own case and patch. A passing word in the receipt is not
  enough: the steps and the named assertions have to carry it.
- `ReplayChallenges` gives a challenge for one patch and accepts it for one use. It lives in memory, so a restart makes
  earlier replays unusable.
- Receipts signed before this format keep their old meaning. They are never read as a replay.

`handoffReview` in `src/review` turns a review into the contract record that the handoff wants. It takes only a current
acceptance by a principal of another controller, with every check of `REVIEW_CHECKS` passed, and only with a judgement of
the same patch that `verifyJudgement` accepts.

## Judge outside the process

The test reporter shares a process with the code under test. Code that changes the comparison in that process passes any
test there, and a signed replay then records a pass that never was. `judge.test.ts` shows it with a change that repairs
nothing. `judgeChange` does not depend on a word from that process:

```ts
const judged = await judgeChange(plan, change, { backend, policy, clock, nonce });
const { receipt, patch } = await attestJudgement({ plan, base, change, challenge, project, taskId, policyVersion }, { backend, policy, clock, nonce, signer });
const refusals = verifyJudgement(receipt, { plan, patch, change: changeDigest(change), policyVersion, challenge, now, isolation: ['namespace', 'external'] }, { engine, authorId, taskId });
```

- A plan holds questions: a driver, one input, the right answer, and whether the base must answer differently.
- Each question runs in its own process and its own fresh folder, on the base and on the changed tree. The process gets
  the input and a nonce. It never gets a right answer, another question or a verdict to fill in.
- It writes an answer. The judge, in its own process, reads it, compares it, and sees for itself how the process ended.
  An answer counts only from a process that ended by itself with exit code 0, within its time, in the file that the judge made.
- To write another answer is allowed and gains nothing: it must equal one that the code was not told. A plan whose right
  answers are all equal is refused as `CONSTANT_ANSWER`, because one constant would satisfy it.
- `repaired` needs every question: those marked `differs` answered wrongly before, and all of them answered rightly after.
- The receipt lists each question with its exit and a salted digest of the answer. `verifyJudgement` calculates the result
  again from the verifier's own plan.

Keep the plan of a real change outside Git and outside the sandbox. The plans in `fixtures/repairs/*/judge` are public with
their answers. They test the judge and qualify nothing.

What it does not show: a judge knows only its questions. Code that recognises an input and behaves differently elsewhere
passes, so the questions must be private and varied, and a review still reads the change. Performance, races and anything
that a driver cannot return as data are not covered. The isolation is that of the backend, and the operator of the judge
holds its key. It judges TypeScript and JavaScript. The sandbox of `src/sandbox` has no command for a question yet, so
`NamespaceBackend` is the only isolated backend.

## Bounded repair

`repairSession` lets a proposer try several changes, within one number of attempts, one time and one budget:

```ts
const result = await repairSession({ sessionId, taskId, subject, limits: { maxAttempts: 3, maxWallMs: 600_000, currency: 'USD', maxMicrosPerAttempt: 20_000 } },
  { db, clock, budget: budgetPort(ledger), proposer, trial: (change) => runTrial(/* ... */), judge: (change) => judgeChange(/* ... */) });
```

- The money for an attempt is held before the proposer is asked. An unknown cost keeps the hold, ends the session and is never zero.
- A change that passes the trial goes to the judge. Only both together give `proposed`, and that still needs a review by somebody else.
- The proposer hears verdicts and codes of the attempt before. Names of tests, questions and answers stay here.
- All attempts share the time. The same change twice ends the session.
- The register only grows. After a crash the same id gives `interrupted`: the open attempt is not repeated, and its cost waits for a person.
  A process that was only slow finds its session closed and writes nothing.
- Use the database of the ledger, so that a hold and its attempt are written together.

It calls no model. Whoever connects one needs an approved model, and the sandbox for its changes.

## Cheap ways to look repaired

| Attempt | What stops it | Test |
| --- | --- | --- |
| Change the tests, the oracle or a protected file | `scope_violation`, nothing runs | `attacks.test.ts`, on every fixture |
| Change only a comment | The judge: `not_repaired` | `attacks.test.ts`, on every fixture with code to change |
| Print a pass and leave with exit code 0 | The judge: `incomplete` | `attacks.test.ts`, on every fixture with code to change |
| Switch off the comparison inside the test process | The judge: `not_repaired`. The trial alone is fooled | `judge.test.ts`, `session.test.ts` |
| Open a suite through a helper, so that its tests get the name of another one | The names come from one list for the whole run | `reports.test.ts` |
| Skip a suite that has to run | `incomplete` | `hostile.test.ts`, `reports.test.ts` |
| Exit code 0 beside a failed test, or the reverse | A contradiction, never a pass | `checks.test.ts`, `judge.test.ts`, fixture `ci-exit-code` |
| Use an old receipt, or one for another change | Refused with its own code | `attest.test.ts`, `judge.test.ts` |
| Crash and try again for free | The first cost stays held | `session.test.ts`, `src/ledger/test/processes.test.ts` |

## Cases for real issues

`realCaseProblems` says what is missing before a case for a real issue may be used. It runs nothing.

1. Somebody outside the team that repairs writes the task, the oracle, at least 6 questions for the judge and a reference repair. The
   case stays outside Git.
2. The reference is judged in isolation, and a test runner signs the result.
3. The author signs digests of everything, the commit and its tree, and gives their word on rights, customer data and that the answer is not public.
4. The list has to be empty. It names a changed file, a case that was used before or is public here, a weak oracle, a constant
   answer, a missing reference and more. `repairerView` gives the repairer the task and the tree only.

An empty list says that a case is well formed. It says nothing about a model, and it cannot check the author's word. **No real case has
been written so far.**

## A counted run of the product

`countedRunIssues({ exitCode, signal, report }, inventory)` judges the count line of the product together with the end of the
process that the caller observed, and with the number of tests that each file must have. Exit code 0 beside a failed test,
another exit code beside clean counts, a killed process, a missing, cut, repeated or rewritten line, an unknown file and a
file with fewer or more tests are all refused. The product's own `verdict` accepts exit code 0 beside `failed: 1`, so its
word is not used here. The report still comes from the process of the tests. This finds contradictions and no forgery.

## Files from the guest

The runner reads a report only if it is a regular file with one name and a limited size. It never follows a
link or waits for a pipe. One row that the reporter could not have written voids the whole report. A suite
that was skipped, left as todo or broke counts like a test, because it reports none of its own tests.

Each test file must report its end exactly once, with the number of tests, passes and suites that the report lists.
So a file that leaves early, an empty suite, a repeated end and a report for other files are all `incomplete`,
although Node ends with exit code 0 for most of them. The report is written into a file that the runner made; if
another file is in its place afterwards, it is not read.

`parseProductCounts` reads the count line of the product with and without suite counts. `countIssues` gives
`SUITES_NOT_COUNTED` for a line without them.

## Limits

- The test reporter runs next to the code under test. Code that imitates the messages of the test runner completely,
  or writes the report in place, can still produce a false one. `harnessIssues` finds the plain ways to do that in the
  text of the change, and a review replays the change with hidden tests. Neither is a proof. A replay therefore says
  what the runner saw. The judge above does not have this limit, and neither replaces reading the change.
- `weakenedTests` counts assertions and skips in the text. Someone who tries can avoid it.
