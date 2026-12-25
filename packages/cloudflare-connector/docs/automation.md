# Supervised automation (#40)

Watches observations, groups anomalies into incidents, proposes one next step, and leads it through a person. Import
from `packages/cloudflare-connector/automation/index.ts`.

**Status: mock-only and shadow mode.** Nothing runs alone. `AUTONOMOUS_EXECUTION` is the constant `false`, there is no
setting for it, and no code path uses it to act. All rules are written code. No model is called.

## Use

```ts
const verdicts = detect(observations, clock);
const incidents = classify(verdicts, { topology, releases, before });
const [episode] = supervisor.take(incidents);
await supervisor.propose(episode.episode, previousArtifact, makeExactPlan);
supervisor.decide(episode.episode, decision);     // a person, for this exact plan
await supervisor.execute(episode.episode);        // the mock engine of #34
supervisor.verify(episode.episode, laterVerdicts, releases);
```

| Step | Rule |
| --- | --- |
| Detect | Fixed limit, share of all requests, or factor over the median of earlier windows |
| Classify | Related resources give one incident. Cost and build failures stay separate |
| Propose | One step: read more, draft a task, or roll back a development Worker |
| Approve | A person approves the digest of the plan. A proposal expires after four hours |
| Execute | Through the operations engine, at most three changes a day |
| Verify | Closes only on normal evidence from a window after the change, about the live version |

- **Unknown is not normal.** Missing, stale, late or thinly sampled data raises no alarm and closes nothing. It is
  listed under `missing`. One exception: if the part that was seen is already over a fixed limit, that is an alarm.
- **A release is blamed** only if the live version had all traffic in the window, and the same signal was normal under
  the version before it.
- **Weak evidence leads to more reading.** An inconclusive release diagnosis (#20) never leads to a change.
- **Production gets a task**, never a change. `toTask` gives the planner (#14) a valid record that writes nothing.
- **Stop.** Anyone can stop at once. Watching goes on. Approvals from before the stop stay void.

## Interfaces to other sessions

- `IncidentTimeline` in [`timeline.ts`](../automation/timeline.ts) is what this module needs from #29. Its interface is
  not published yet, so tests use a memory version. Entries have an id and can arrive twice after a crash. If the
  timeline is down, they wait.
- Evidence uses the `EvidenceItem` and `Diagnosis` types of `src/diagnosis`.
- Approvals are the shared `Decision` record, checked with `refusalOf` from `src/coordination`.

## Before anything may run alone

`gateReport` lists what is missing for an action. The bars were set before the first run.

| Gate | Needed | Now |
| --- | --- | --- |
| Action is local and reversible | yes | Rollback is not local, so it can never qualify |
| Independent shadow decisions, on real evidence | 50 for each action | **0** |
| Agreement with the person | 95% | not measured |
| Interruption drills on a real system, back within 10 minutes | 20 of 20 | **0** real, 20 of 20 on the mock |
| Effects without approval | 0 | 0 on the mock |
| Cost | within the cap | no cost on the mock, real cost unknown |
| Independent review, written activation | yes | **no** |

Mock evidence never counts, and neither does the answer of a person who saw the machine's choice first.

## Refusals and recovery

| Code | When |
| --- | --- |
| `STATE_CONFLICT` | The step does not fit the state of the incident |
| `NOTHING_TO_APPROVE` | The proposal changes nothing |
| `PLAN_MISMATCH` | The plan does something else than the proposal, or leaves development |
| `HUMAN_REQUIRED`, `NOT_ALLOWED`, `NOT_AUTHENTIC` | The answer is not a valid decision of a person |

An incident that is `blocked` waits for a person. The reason says why, for example `NOT_REPAIRED`, `STOPPED`,
`DAILY_LIMIT` or the reason of the engine. Read the timeline and the operation result, then start a new episode.

## Measurements

```sh
node --disable-warning=ExperimentalWarning packages/cloudflare-connector/testing/report.ts
```

Everything comes from synthetic accounts and takes about a second.

| Measure | Result on the mock |
| --- | --- |
| Incident class: recall, precision, false alarms in 25 healthy situations | 29 of 29, 29 of 29, 0 |
| Posture, two blind sets at first sight: recall, precision | 97.2% and 99.0%, 98.1% and 99.0% |
| Posture, false alarms at first sight | 1.7% and 0.9% |
| Deployments, recoveries | 10 of 10, 10 of 10 |
| Interrupted deployments left inconsistent | 0 of 95 |
| Interrupted incidents back in a known state in time | 20 of 20, slowest 135 s of simulated time |
| Requests for one read, calls for one deployment | 8.3, 10 |
| Bills split without a gap; money moved without a rule | 200 of 200; 0 |

The incident situations were written by the author of the rules. So the first row is a regression test, not a measure
of accuracy.

## Not covered

- Real telemetry, real people in shadow mode, real cost and production latency.
- The limits in `RULES` are first proposals. They need real baselines.
- Notifications. Nothing is sent to anybody.
