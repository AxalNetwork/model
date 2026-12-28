# Change plans (#34)

Plans a Cloudflare change, shows what it would do, and runs approved plans against a mock development account. Import
from `packages/cloudflare-connector/operations/index.ts`.

**Status: mock-only, and live execution does not exist.** The only executor type is `MockExecutor`. A real one needs
its own issue, review and approval. Nothing here can unlock it.

## Use

```ts
const plan = makePlan({ project, change, target, from: await port.read(target), requestedBy }, { clock, profile });
const look = await preview(plan, port);          // reads only
const report = dryRun(plan, state);              // pure: no service, no clock
engine.submit(plan, decision);                   // a person approved this exact digest
const result = await engine.run(plan.id);
```

A plan is data. It names the target, the environment, the digest of the state it was made from, the desired state,
every changed value, the artifact, each step with its undo, the postconditions, the owner and the recovery. The digest
covers all of it, so an edited plan is refused. There is no shell command in it.

| Change | Runs in the mock | Recovery |
| --- | --- | --- |
| Deploy, promote or roll back a Worker version; set a binding | yes | Previous version gets all traffic |
| Set routes; set queue consumer settings | yes | Undone in reverse order |
| Create storage | yes | None. An empty store stays, and a person is told |
| Migrate or restore a database | **never** | Stop. A Worker rollback does not undo a migration |
| DNS, custom domain, WAF, Access, secret, deletion | **never** | Stop |

**What a plan says about itself does not count.** Anybody can edit a plan and give it a new digest. So the engine looks at
the change itself (`dispatchBlockers`), and derives the steps again from the change and the state it has just read. A DNS
change with the steps of a route change is refused before anything is sent, also with an approval.

"Never" plans can still be made and previewed. The same holds for every plan for preview, staging or production.

## Before an approval

- `configurationDiff` gives one line for each version, binding, route, queue and store that changes, with a question for
  the reviewer, such as `OTHER_DATA_BEHIND_THE_SAME_NAME` or `THIS_ADDRESS_LOSES_THE_WORKER`.
- `dryRun` plays the plan and the way back from every step. It names what stays behind and who has to approve what. The
  same plan and state give the same digest. It shows our logic and not what Cloudflare would answer.
- `rollbackOptions` lists the versions to go back to, with the reason against each one. The engine asks the same question
  again at the moment it runs.

- `laterRollback` in the dry run names what a rollback after a success would leave behind. It brings back the version, and
  no routes, queue settings or stores.
- `driftSince(plan, was, now)` explains a `STALE_STATE`: what somebody else changed, and whether the plan would have
  overwritten it. The next step is always a new plan and a new approval.

## StudioOS release

Production stays in StudioOS's own workflow. A production plan only holds a `handoff`: the workflow, the commit and the
names of the checks. Nothing here unlocks it, however good the evidence is.

StudioOS has two gates, and they ask for different checks:

| Gate | Checks at StudioOS commit `3623f3b15a` | Function |
| --- | --- | --- |
| Merge rules of `main` | 7, among them `Dependency Review`, which runs in the merge queue and never on `main` | `admissionBlockers` |
| Admission of the release workflow | 6 runs on `main` | `releaseBlockers` |

Before a release is proposed, `admissionBlockers` compares fresh evidence for the exact commit. The numbers above are
no authority: the merge rules are read again, and any difference from the profile stops the proposal.

| Blocker | When |
| --- | --- |
| `RULESET_MISSING`, `_STALE`, `_INCOMPLETE`, `_OTHER_COMMIT`, `_OTHER_REPOSITORY`, `_AMBIGUOUS` | The merge rules were not read in full for this commit in the last 15 minutes |
| `RULESET_CHECK_NEW`, `RULESET_CHECK_GONE` | A check was added, removed or renamed. A person updates the profile |
| `MERGE_CHECK_MISSING`, `MERGE_CHECK_NOT_GREEN`, `CHECK_AMBIGUOUS` | No green run for this commit, or another workflow uses the name of the check |
| `ENVIRONMENT_UNKNOWN`, `_MISSING`, `_AMBIGUOUS`, `_STALE` | There is not exactly one environment with this name |
| `ROLLBACK_TARGET_MISSING`, `_INVALID`, `_IS_CANDIDATE`, `_GONE`, `_UNKNOWN`, `_STALE`, `ROLLBACK_BLOCKED` | There is no version to go back to |
| `ROLLBACK_TARGET_NOT_APPROVED` | No person approved this exact version |

A commit that skipped the merge queue has no `Dependency Review` run, so it is refused.
 `wranglerConflicts` names settings that would break the current `wrangler.toml`, such as path
routes, `workers_dev`, source maps or other queue settings. The facts are in
[`profiles/studioos-release.json`](../operations/profiles/studioos-release.json), read at StudioOS commit `3623f3b15a`.

## Life of an operation

| End | Meaning |
| --- | --- |
| `succeeded` | Every step and postcondition was read back |
| `recovered` | Something failed, and the old state was read back |
| `refused` | Nothing changed |
| `needs_person` | The state is not one this plan explains. Nothing more is sent |
| `unknown` | No answer yet. Run the operation again to find out |

- **Approval.** A person who did not ask for the plan approves its digest. It ends after one to four hours. It is
  checked again before every step.
- **Stop.** Anyone may stop. Every approval from before the stop is void. A half-made change is still taken back.
- **Cancel.** `cancel(id, reason)` ends one operation. Anyone may do it, and it is final. Steps that were already made are
  taken back. A finished operation stays as it is.
- **A "no" after a "yes".** `object(plan, decision)` takes in the denial of a person. It beats every approval of this plan, for
  every engine and for good. A run that is not finished is taken back (`APPROVAL_DISPUTED`). The engine asks once more after the
  last step, also whether the approval was revoked. A stop, a cancellation or the end of the session at that point changes
  nothing: they ask that nothing more is sent.
- **Session.** If the host session ends, nothing more is sent, not even the way back.
- **Scope.** With `scopeRef` the host gives a digest of its grants. If it is another one than at the submission, nothing
  more is sent. Without `scopeRef` the engine only knows whether the session is live.
- **Age.** A plan counts for 24 hours after its state was read, also with a new approval.
- **Concurrent change.** The state is read before and after each step. If somebody else changed it, the engine stops and
  leaves their work alone.
- **No answer.** The change is never sent again. The engine reads the state. "Not there" counts only after two minutes,
  because a slow request can still arrive.
- **Restart.** Each change is written down before it is sent. Another process continues from that record. One that lost
  its lease sends nothing.

| Refusal | When |
| --- | --- |
| `EXECUTION_DISABLED` | The change or the environment never runs here |
| `STALE_STATE`, `STATE_TOO_OLD` | The state changed, or was read more than 15 minutes ago |
| `STEPS_NOT_FROM_CHANGE` | The steps are not the ones that the change needs |
| `PLAN_STALE` | The state that the plan was made from was read more than 24 hours ago |
| `APPROVAL_DISPUTED` | A person said no to this plan |
| `CANCELLED`, `SCOPE_CHANGED` | Somebody ended this operation, or the session has other grants now |
| `PLAN_CHANGED`, `SUBJECT_CHANGED` | The plan or the approval is about something else |
| `APPROVAL_STALE`, `APPROVAL_BEFORE_STOP`, `NOT_AUTHENTIC` | The approval no longer counts |
| `TARGET_BUSY`, `TARGET_UNSETTLED` | Another operation on this target is not finished |
| `LEASE_LOST` | The process slept longer than its lease and another one took over. It may neither send nor write anything more. Ask for the `result` again |
| `DURABLE_OBJECT_MIGRATION`, `BOUND_RESOURCE_GONE`, `VERSION_NOT_AVAILABLE`, `SPLIT_DEPLOYMENT` | Cloudflare would refuse the rollback, or there is no single version to return to |

## Recovery by a person

For `needs_person`, read `result(id)`. It lists each step and what is known about it. Then `effectsOf(plan, was, now)` compares
a new read with every step: `applied`, `absent` or `unclear`, which is neither the old nor the planned value. `foreign` names
what changed although no step touches it. It does not say who made a change. After that make a new plan from the state as it is now. Do not run the old one again.

## Is the problem gone?

`succeeded` says that the new state is there. `verifyRemediation` says whether it helped. It needs the names of the
checks that must be good, and looks that began after the change. The end of the change comes from the journal: a caller who
names an earlier one gains nothing.

It also needs `await engine.recheck(id)`, made after the change. That reads the target once more and asks whether somebody took
back the approval. It sends nothing.

| Verdict | When |
| --- | --- |
| `verified` | The operation succeeded and every required check is good |
| `failed` | A look after the change shows the problem |
| `unverified` | Something is missing, unknown, too old or from before the change; the target changed since (`STATE_CHANGED_SINCE`); or the approval no longer holds (`DECISION_WITHDRAWN:…`). That it only ran out does not matter |

`postureCheck(before, after, control, resource)` turns a posture report into such a check. An exception is not a fix. `before`
is the report that showed the problem. With a relaxed baseline or another zone the check is `unknown`, and never good.

## Evidence

`operations/test/operations.test.ts` runs all of this in about a second. `strict.test.ts` holds the cases between a plan, its
approval, its run and the look afterwards. `withdrawn.test.ts` holds permissions that end late, and half-made changes.

| Measure | Result on the mock |
| --- | --- |
| Deployments with matching digest, ten in a row | 10 of 10 |
| Recoveries from a bad release, ten in a row | 10 of 10 |
| Effects in production | 0 |
| Interruptions: at every read and change, also during recovery | 95 runs |
| of these: as planned, old state, person called, inconsistent | 23, 63, 9, 0 |
| Changes sent twice | 0 |
| Calls for one deployment, reads included | 10 |

The digest stands for a synthetic build. No Worker was built or uploaded, so these runs show the logic and not that
Cloudflare behaves this way.

**Receipts.** `receiptOf` gives the shared record of one end of an operation. Keep it with `RecordStore` from `#shared`:

```ts
new RecordStore(db, plan.project).put(receiptOf(plan, engine.result(plan.id), decision, times));
```

The store never changes a receipt. The same one again is a `duplicate`, and another content under its id is refused with
`DIGEST_CONFLICT`. An operation that is still unknown has a receipt that says so. Its later end is a second receipt. The
engine stores no receipt by itself.

## Not covered

- A request that arrives after the two minutes. The next plan then sees `STALE_STATE`.
- Gradual deployments. A split deployment is refused.
- Cron triggers, Workflows, Durable Object migrations.
- Cloudflare's own dry run for rulesets needs a token that can write, so it is not used.
- Time to verification on a real account.
