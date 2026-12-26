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
to make them fail instead. CI does not do this for `src/runner` yet, so its isolation is tested only locally.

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
acceptance by a principal of another controller, with every check of `REVIEW_CHECKS` passed.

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
  text of the change, and a review replays the change with hidden tests. Neither is a proof. A receipt therefore says
  what the runner saw, and never replaces reading the change.
- `weakenedTests` counts assertions and skips in the text. Someone who tries can avoid it.
