# Incidents and offline notifications (#29)

`src/incidents/` joins sanitized observations about one release, or about one resource such as a queue or a database, into an incident
with a timeline, and rehearses the notifications for it. It has no network and no model. The only notification sink is in memory, and no option names a
channel, an address or a credential.

```ts
import { fromJob, IncidentEngine, MemorySink, Outbox, renderTimeline } from '../incidents/index.ts';

const engine = new IncidentEngine({ scope, clock });          // scope lists the services and hosts that are allowed
const report = engine.ingest(observations);                   // send `report.deferred` records again
const outbox = new Outbox({ sink: new MemorySink(), persist }); // `persist` keeps the delivery ledger
outbox.plan(engine.incidents());
outbox.drain();
console.log(renderTimeline(engine.incidents()[0]!));
```

## The shared observation

[`observation.ts`](../../src/incidents/observation.ts) is the interface for every connector, including the Cloudflare
connector of #36. `OBSERVATION_JSON_SCHEMA` is the same contract as JSON Schema. Build a record with `observe`.

- **It is closed.** It has enumerations, identifiers, times and digests, and no field for a message, URL, log line or
  person. An unknown field is refused before anything is stored. The refusal names neither the field nor its value.
- **`releaseSha` is the release that the record is about.** `servedSha` is what the host answered. If they differ, the
  result does not count for this release.
- **`work` is a digest of the job, probe or migration name.** Only a version check, a rollback or a metric may leave it out.
- **`startedAt` is needed for a recovery.** Without it, a pass proves nothing about an earlier failure.
- **A missing signal is `unknown` with a `gap`.** A measure with no samples has no value. It is never zero and never a pass.
- **Hosts must be in the scope.** A customer's own domain must not be listed there.

`fromJob`, `fromRun`, `fromCheck`, `fromHostVersion` and `fromMigration` make observations from the records of #10 and
#20. The caller says which stage and host a job belongs to. What cannot be placed is returned as a gap.

## Resource observations

[`resource.ts`](../../src/incidents/resource.ts) is a second contract, `axal.resource-observation/1`, for what has no release: a queue, a database, a cost.
The release contract is unchanged, and a test pins its digest. Use `observeResource` or `RESOURCE_OBSERVATION_JSON_SCHEMA`.

- **No release is made up.** `release` is `null` unless a verified record names it, with its repository, commit and evidence digest.
- **Unknown is never well.** `normal` needs a complete value within its limit. A partial read has a `lowerBound`, not a value. An unknown status names its gap.
- **The unit is in the name of the signal.** With `comparison: 'share'`, the value stays a count and the threshold is that share worked out as a count.
  One unit is not confirmed: Cloudflare's page does not state the unit of CPU time, so read `worker-cpu-us` as probably microseconds until a live read shows it.
- **`stale`** is a gap of this contract only: the source answered with a window too old to speak of now.
- **`shared`** means that a whole account or zone was measured, so the result is not proven to be this resource's.
- **One engine takes both kinds.** `engine.releases()` and `engine.resources()` give them apart. A release incident and a resource incident are never merged.
- **One outbox and one timeline.** An incident, a notification and an outbox now have version 2, with the kind of the incident. `IncidentTimeline` is the port for steps
  such as a check or a person's decision, and `renderTimeline(incident, steps)` shows both in order.

`fixtures/incidents/resource-scenarios.json` holds the scenarios.

## How the state is decided

An incident is one service, environment and release. It holds tracks: the same work, at one stage, on one host. Each
track fails and recovers alone. The state is a pure function of the set of observations, so repeats and order do not matter.

| State | Meaning |
| --- | --- |
| `open` | A track has a problem with no accepted recovery |
| `acknowledged` | A person took every live track. A new problem, or a new failure after a recovery, opens it again |
| `unknown` | No problem is open, but a needed signal is missing or came from another version |
| `recovered` | Every track has an accepted recovery, and no signal was lost or came from another version after it |

A recovery is a complete pass of the same work, on the same host and release, that began after the last problem and is not an
earlier or the same attempt. A live check must also report this release as served. A queue delay ends when that run gets
a runner, or when a wait that began later does.

These never close an incident: silence, a cancelled or skipped run, a stale smoke result, a later release or a finished
rollback. After a rollback the incident stays open, and `rollback` says `reported` or `confirmed`.

`original` is the first problem in event time. It is what was seen first, not a proven cause. A late record of an
earlier problem can replace it. `phases` keeps queue wait, execution, verification and rollback apart.

## Notifications

A message is sent when the state is news: `opened`, `updated`, `acknowledged`, `reopened`, `recovered` or `unknown`. Another
failure of the same open problem is not news. The design follows the StudioOS contracts D5664 and D5665: metadata only,
a stable key for each message, and no blind repeat of a send with an unknown result.

- **Refused delivery:** after three refusals the message is `failed`. The next `plan` queues it again under the same key while the incident is unchanged.
- **Interrupted delivery:** if the answer is lost, or the process stops during a send, the message is `delivery-unknown`.
  `reconcile` asks the sink. Only proof that it did not arrive allows another send.
- **Backpressure:** `ingest` reads up to 500 records and returns the count of the rest as `deferred`. A full outbox returns the incidents
  that did not fit. A waiting message is replaced by a newer one for the same incident, so a reader may get `recovered`
  without `opened`. It still holds the first problem.
- **Emergency stop:** `outbox.stop()` works between two sends and survives a restart. Incidents are still recorded. `resume` ends it.

## What nobody watches

The engine sees only what arrives, so a signal that is never sent looks as quiet as a healthy one. [`signals.ts`](../../src/incidents/signals.ts) makes that visible.

- `reconcileSignals(sent)` compares the contract with what a reader can send. The Cloudflare connector on `main` sends 10 of the 14 signals, and none is refused.
  Session 05's open [pull request 116](https://github.com/AxalNetwork/model/pull/116) adds `queue-backlog`, `storage-bytes` and `workflow-failures`. **Nothing sends `database-errors`**, with or without it: the connector has no counter for
  failed queries that it can read. A test fails if any other signal stops being sent.
- `watchReport(expected, readings, clock)` gives each expected signal as `current`, `stale`, `unreadable` or `never-read`. `complete` is true only when all of them speak for now.
- `correlateDeployments(incident, events, { complete })` names verified deployments shortly before or during the first bad window. `near` is a reason to compare, never a
  cause. `none-near` needs a complete record of deployments; otherwise the answer is `unknown`.

## Rehearsal

```bash
node --disable-warning=ExperimentalWarning src/incidents/rehearse.ts
```

Twelve steps on made-up readings, with the sink in memory: a problem, a repeat, a deployment close in time, a lost signal, a stale recovery, a restart, a real recovery, a
delivery whose answer is lost, and silence. It prints a receipt with a digest and ends with exit code 1 if a step goes otherwise. It proves nothing about a real channel or a real incident.

## From an incident to a plan

The [technical brief](../planning/README.md#technical-brief) turns a verified incident into steps to reproduce, repair, prove and release it. An incident that rests on a lost signal gives no plan.

## Replay and rollback

`engine.checkpoint()` holds the evidence and `outbox.snapshot()` holds the ledger. Keep them apart. To go back, restore
an older checkpoint, ingest everything after it in any order, and keep the newest ledger. Both are checked by digest, and
every observation is validated again. An older ledger is safe with this sink: a key that it already holds is not sent again.

```bash
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test "src/incidents/**/*.test.ts"
```

This runs the scenarios in [`scenarios.json`](../../fixtures/incidents/scenarios.json), each also 30 times in random
order with repeats: queue delay, stale smoke, interrupted delivery, failed migration, mismatched hosts and a cancelled run.

## Speed

Measured on a shared 4-core cloud machine with Node 22, on synthetic events:

| Test | Result |
| --- | --- |
| 10,000 events, 250 incidents, batches of 500 | 0.6 s in total, slowest batch 39 ms |
| Peak heap in that test | 51 MB |
| Largest lag between event and receipt (set by the test data) | 60 s |
| Dropped events, repeated notifications | 0, 0 |
| 10,000 events in one incident, read after each batch | 1.0 to 1.2 s |

## Limits

- All events are synthetic. No real StudioOS incident or Cloudflare signal was read.
- The author wrote the scenarios and their expected results. A person who runs StudioOS should check them.
- The engine keeps every observation, up to 50,000, and has no expiry. After that it defers everything. Start a new engine for a new period.
- Checkpoints and ledgers are text. The caller stores them. A digest finds damage, but does not prove who wrote the file.
- `acknowledge` checks the form of a person's id, not who is calling. The caller must authenticate.
- A release that was replaced stays open until it is verified again or a new engine is started. The timeline says when
  another release was verified on the host.
- The secret scan is a backstop. The closed fields are the real control.
