# Change plans (#34)

Plans a Cloudflare change, shows what it would do, and runs approved plans against a mock development account. Import
from `packages/cloudflare-connector/operations/index.ts`.

**Status: mock-only, and live execution does not exist.** The only executor type is `MockExecutor`. A real one needs
its own issue, review and approval. Nothing here can unlock it.

## Use

```ts
const plan = makePlan({ project, change, target, from: await port.read(target), requestedBy }, { clock, profile });
const look = await preview(plan, port);          // reads only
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

"Never" plans can still be made and previewed. The same holds for every plan for preview, staging or production.

## StudioOS release

Production stays in StudioOS's own workflow. A production plan only holds a `handoff`: the workflow, the commit and the
six required checks. `releaseBlockers` repeats the admission rules, so missing evidence shows up early. Green checks do
not unlock a plan here. `wranglerConflicts` names settings that would break the current `wrangler.toml`, such as path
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
- **Session.** If the host session ends, nothing more is sent, not even the way back.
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
| `PLAN_CHANGED`, `SUBJECT_CHANGED` | The plan or the approval is about something else |
| `APPROVAL_STALE`, `APPROVAL_BEFORE_STOP`, `NOT_AUTHENTIC` | The approval no longer counts |
| `TARGET_BUSY`, `TARGET_UNSETTLED` | Another operation on this target is not finished |
| `DURABLE_OBJECT_MIGRATION`, `BOUND_RESOURCE_GONE`, `VERSION_NOT_AVAILABLE`, `SPLIT_DEPLOYMENT` | Cloudflare would refuse the rollback, or there is no single version to return to |

## Recovery by a person

For `needs_person`, read `result(id)`. It lists each step and what is known about it. Compare the state with
`previous.digest` in the plan, then make a new plan from the state as it is now. Do not run the old one again.

## Evidence

`operations/test/operations.test.ts` runs all of this in about a second.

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

## Not covered

- A request that arrives after the two minutes. The next plan then sees `STALE_STATE`.
- Gradual deployments. A split deployment is refused.
- Cron triggers, Workflows, Durable Object migrations.
- Cloudflare's own dry run for rulesets needs a token that can write, so it is not used.
- Time to verification on a real account.
