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
| Detect | Fixed limit, share of all requests, or factor over the median of earlier windows. On request, traffic that falls to a tenth of it |
| Classify | Related resources of one account and one environment give one incident. Cost and build failures stay separate |
| Propose | One step: read more, draft a task, or roll back a development Worker |
| Approve | A person approves the digest of the plan. A proposal expires after four hours |
| Execute | Through the operations engine, at most three changes a day |
| Verify | Closes only when **every** alarm of the incident is normal in a later window. After a change, that window is about the live version |

- **Two accounts can use one alias.** Numbers, baselines, releases and incidents are kept by account, alias and
  environment. Give releases by `resourceKey({ account, resource })`.
- **An old window says nothing about now.** If it ended more than three windows and three hours ago, the answer is
  `WINDOW_TOO_OLD`, even if it was read a moment ago.
- **Unknown is not normal.** Missing, stale, late or thinly sampled data raises no alarm and closes nothing. It is
  listed under `missing`. One exception: if the part that was seen is already over a fixed limit, that is an alarm.
- **An older hour does not stand in for a newer one.** If other numbers of the signal are known for a later window, the
  answer is `NEWER_WINDOW_UNREAD` instead of `normal`. If nothing of the later window was read, the older one still counts
  until it is too old, so name the numbers you rely on with `coverageOf`.
- **Hardly any traffic is not good news.** Three requests without an error look normal to every other rule. Give `detect`
  `[...RULES, ...TRAFFIC_RULES]` to compare requests with the median of at least five earlier windows, when that median is
  1,000 or more. No rows at all stays unknown, because an idle site and an unread one look the same. A site that is quiet
  at night needs a rule of its own. The record of the incident engine has no signal for it yet, so it is not a default and
  `handOver` counts it as `no-signal`.
- **A history belongs to one Worker of one environment.** The key of `releases` has no environment. A history that was
  read for something else counts as not read. After a change, one that names no resource proves no recovery.
- **One hour counts once.** Verdicts that arrive again, or in another order, change no answer. Where two looks at one hour
  differ, the worse one counts.
- **Conflicting reads are unknown.** If one read of a window said "too much" and a later one says "all is well", the
  answer is `CONFLICTING`.
- **A release is blamed** only if the live version had all traffic in the window, and the same signal was normal under
  the version before it.
- **Weak evidence leads to more reading.** An inconclusive release diagnosis (#20) never leads to a change.
- **Production gets a task**, never a change. `toTask` gives the planner (#14) a valid record that writes nothing.
- **Stop.** Anyone can stop at once. Watching goes on. Approvals from before the stop stay void, and
  nobody can approve during one. A stop that cannot be read counts as a stop.

## Deployments and health

`correlate(incident, history, before)` says how the last deployment fits to an incident. The answer is `supports`,
`contradicts` or `inconclusive`, with a reason such as `ALREADY_BAD_BEFORE` or `DEPLOYED_DURING_INCIDENT`. `cause` is
always `not_established`: a match in time is a reason to look and no proof.

`healthOf(required, verdicts)` gives one service `healthy`, `degraded` or `unknown`. It is `healthy` only if every rule
that you name was answered. `open` lists the others.

## What else changed

`surroundings(incident, { topology, releases, infrastructure })` lists deployments and changes of the infrastructure in
the six hours before an incident and while it lasted, for its resources and the related ones.

- An inventory shows only that something changed between two reads. If that time overlaps the start of the incident, the
  position is `unclear`.
- A change after the last bad window is left out, because it cannot explain it.
- A change needs its `environment`. One of another environment is left out. Without the field the change is listed, `unread`
  says `environment_not_named`, and no correlation is supported.
- `none_seen` needs complete lists for the whole time. If one was not read, is too short, too old or contradicts itself,
  the state is `unknown` and `unread` names it.
- `cause` is always `not_established`, here and in `correlate`. No function of this package proves a cause.

## When an incident is over

For records that were stored, take the verdicts from `detectStored`: a record that proves nothing also takes the good news
from its resource. See [stored observations](stored-observations.md).

`supervisor.recovery(episode, verdicts, releases)` gives the answer that `verify` acts on, and changes nothing. It is
`recovered`, `not_recovered` or `unproven`, with a reason for each alarm.

After a change, the good windows must also be about the deployment that is live since then. These reasons keep the
incident where it is, besides those of `bindVersion` in [observations](observations.md). They also count when the change
did not help or was taken back. Only a plan that was refused before its first step needs no history:

| Reason | What it means |
| --- | --- |
| `history_stale` | The list was read more than an hour ago |
| `not_the_live_version` | A newer deployment came after the window |
| `change_not_in_history` | The live deployment is older than the change |

A bad hour that `verify` has seen stays bad. Only a later hour can close the incident, not a better reading of that one.

A release regression is named only if the version just before was measured as normal. If a deployment in between was
never measured, no version is blamed.

## What may be said about an incident

`reasonAbout` puts everything that is known about one incident into one record, `axal.incident-reasoning/1`. Each
statement has one of five kinds:

| Kind | It means |
| --- | --- |
| `observed` | A number or a change that was read |
| `possible_explanation` | It was close in time. `limits` says why no more is claimed |
| `supported_correlation` | Every alarm was normal before it and bad after it, all lists were read, and nothing else fits |
| `verified_recovery` | Later evidence shows that every alarm is normal |
| `missing_evidence` | What could change the answer |

No kind says that something was the cause, and `cause` is always `not_established`. A change during the incident is
only `observed`, because it is too late to explain the start.

| Limit | Why it is only possible |
| --- | --- |
| `ANOTHER_CHANGE_FITS_TOO` | Two changes fit equally well |
| `NOT_EVERYTHING_WAS_READ` | A list is missing, too short or too old |
| `NOT_SHOWN_NORMAL_BEFORE` | An alarm has no usable reading from before the change, or a whole hour between the last good one and the first bad one is missing, unknown or contradicted |
| `TIME_UNCLEAR` | The change could lie in the first bad window |
| `ALREADY_BAD_BEFORE`, `NORMAL_UNDER_THIS_VERSION`, `NORMAL_AFTER_THE_CHANGE`, `SAME_VERSION` | The numbers speak against it |

Readings without a rule, such as the operations of KV and R2, go in as `context`. They are told and never judged.
Whenever a D1 database is involved, the record says that its failed queries cannot be read.

```ts
const record = reasonAbout({ project, incident, verdicts, before, topology, releases, infrastructure, context, recovery });
```

**Contradictory evidence.** `Verdict.contested` names the contradictions of `examineReadings` in the evidence of a
verdict. An anomaly still warns. A normal verdict with contested evidence gives `EVIDENCE_CONFLICTS`: the incident stays
open, and the service is not called healthy. The next window without a contradiction can prove both. Two different
answers of one instant are `CONFLICTING`.

`testing/reasoned-incidents.ts` has 19 authored cases over Workers, queues, D1, KV, R2 and Workflows. The author of the
rules wrote the answers, so they are no independent evaluation.

## Records for the incident engine

`handOver` turns each verdict into `axal.resource-observation/1` and gives it to a port. Session 03 owns that record and
its engine in `src/incidents/` (#29). This package cannot import them, so it repeats the fields, and a test in the root
repository gives the records to the real engine.

- Development and shared resources, and those without a release, have a place in this record.
- A record of a Worker without a release is counted under `unlinked`, with the reason of `bindVersion` or `commit_unknown`.
- A verdict that cannot be sent is counted under `dropped` or `refused`, with the reason.
- `release` is a link and never the identity. It is set only for a Worker, when a deployment record shows that one
  commit had all the traffic in the window. A queue, a database or a bill never gets one.

Every signal of the record has a rule, except `database-errors`: Cloudflare documents no count of failed D1 queries.
`UNFILLED_SIGNALS` says so.

`testing/incident-receipt.ts` leads one synthetic incident through the real record and the real engine, with an hour that
nobody could read, and prints a receipt. A real incident and an independent reviewer are still `pending`.

## Who hears of it

`Escalation` decides which role should hear what. It changes no incident, and **no sink that reaches somebody exists**:
the only type is a memory sink that signs a mock receipt.

| Notice | When |
| --- | --- |
| `OPENED` | At once, to `on-call` |
| `ESCALATED` | After 15 minutes to `incident-lead`, after an hour to `owner`. An answer of a person gives four quiet hours |
| `BLOCKED` | At once, to `incident-lead` |
| `CLOSED` | Once, if somebody was told before. Never for missing evidence |
| `HELD_BACK` | More than ten in an hour. It has the count, and the others stay stored |

A notice has codes, a role and the alias of the resource. It has no field for text. Without a valid receipt it waits.

## Incidents over several services

`testing/multi-service.ts` has 16 situations with late, missing and contradicting signals. The author of the rules wrote
them and their answers, so each is marked `authored-synthetic`. They check the code. They measure nothing about real services.

## Trying a local action

`simulateLocal` does an action such as `task.draft` on a copy, undoes it, and compares the digests. It writes nothing.
It refuses everything that touches Cloudflare (`NOT_LOCAL`), and everything during a stop (`STOPPED`).

## Interfaces to other sessions

- `IncidentTimeline` in [`timeline.ts`](../automation/timeline.ts) is what this module needs from #29. Its interface is
  not published yet, so tests use a memory version. Entries hold codes and no text, name the resource and no release, have an
  id and can arrive twice after a crash. If the
  timeline is down, they wait.
- Evidence uses the `EvidenceItem` and `Diagnosis` types of `src/diagnosis`.
- Approvals are the shared `Decision` record, checked with `refusalOf` from `src/coordination`.

## Cancel, and a changed scope

`cancel(episode, reason)` ends the work on one incident, and anyone may do it. Before the change it blocks. During the
change the engine takes back what it did, at the next `execute`. After the change there is nothing to cancel.

A "no" of a second person beats the "yes", at any time. The incident is `blocked` with
`APPROVAL_DISPUTED`. During the change the engine takes it back at the next `execute`. After the change good numbers do not
close the incident: a person has to look at a change that stands on no approval. The same happens when the approval turns out to be revoked.

An approval
also holds only for the grants of its moment: with others the incident is blocked with `SCOPE_CHANGED`.

## The whole way in shadow

`testing/shadow-response.ts` plays 27 cases through eight stages: monitoring, investigation, evidence, proposed fix,
approval, change, rollback and recovery check. Cases interrupt it with a stop, a cancellation, a crash, a lost answer,
other grants, two people who disagree, a changed Worker, a double request, a late answer and missing evidence. Each run is a record with one line
for each stage and a digest. All cases are `authored-synthetic`: they show that the code does what its author meant.

## Packets for a person

`testing/automation-packets.ts` turns situations into packets without a class, a title or the answer of the machine. A
person fills in a sheet, and `grade` compares it with the rules.

```sh
node packages/cloudflare-connector/testing/automation-packets.ts export > packets.json
node packages/cloudflare-connector/testing/automation-packets.ts sheet packets.json > sheet.json
node packages/cloudflare-connector/testing/automation-packets.ts grade packets.json sheet.json
```

`notCountedBecause` is never empty. The authored set shows how it works, and its classes are public in this repository.
A set that can count comes from somebody else and has real evidence. [acceptance.md](acceptance.md) says what is needed.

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

After `stop`, `standing(project)` says what is `blocked`, `inFlight` and `waitingForAPerson`. Run each entry of `inFlight`
once more, also while everything is stopped: it then ends in a known state and sends no new step forward.

| Code | When |
| --- | --- |
| `STATE_CONFLICT` | The step does not fit the state of the incident |
| `NOTHING_TO_APPROVE` | The proposal changes nothing |
| `PLAN_MISMATCH` | The plan does something else than the proposal, is about another Worker or account, or leaves development |
| `STOPPED` | Everything is stopped |
| `HUMAN_REQUIRED`, `NOT_ALLOWED`, `NOT_AUTHENTIC` | The answer is not a valid decision of a person |

An incident that is `blocked` waits for a person. The reason says why, for example `NOT_REPAIRED`, `STOPPED`,
`DAILY_LIMIT` or the reason of the engine. Read the timeline and the operation result, then start a new episode.

## Measurements

```sh
node --disable-warning=ExperimentalWarning packages/cloudflare-connector/testing/report.ts
```

Everything comes from synthetic accounts. `testing/evidence.ts` gives the same without the times of the machine, with a
digest of the code and of the result. Anybody can repeat it, and compare with `evidence.ts <digest>`.

| Measure | Result on the mock |
| --- | --- |
| Incident class: recall, precision, false alarms in 31 healthy situations | 35 of 35, 35 of 35, 0 |
| Posture, three blind sets at first sight: recall | 97.2%, 99.0%, 98.0% |
| Posture, critical violations at first sight | 85 of 88, 83 of 85, 60 of 62. The gate asks for all |
| Deployments, recoveries | 10 of 10, 10 of 10 |
| Interrupted deployments left inconsistent | 0 of 95 |
| Interrupted incidents back in a known state in time | 20 of 20, slowest 135 s of simulated time |
| Requests for one read, calls for one deployment | 9.1, 10 |
| Bills split without a gap; money moved without a rule | 200 of 200; 0 |

The incident situations were written by the author of the rules. So the first row is a regression test, not a measure
of accuracy.

## Not covered

- Real telemetry, real people in shadow mode, real cost and production latency.
- The limits in `RULES` are first proposals. They need real baselines.
- Notifications that reach somebody.

### Unresolved operations

A healthy window can describe service health while a mock operation still requires reconciliation. An operation that is
running, unknown or marked `needs_person` cannot close the incident. Recheck a finished change under the scope that
approved it. If that scope has ended or changed, the verification read is withheld. The operation journal preserves any
uncertain step and keeps other plans on that target from sending changes.
