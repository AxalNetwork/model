# Observations (#36)

Reads what Cloudflare reports about a resource and says how far the number can be trusted. Import from
`packages/cloudflare-connector/observations/index.ts`.

**Status: mock-only.** No Cloudflare account has been read. Field names come from Cloudflare's documentation and from
the types in its `cloudflare` npm package 7.5.0, both read on 2026-12-25.

## Use

```ts
const registry = createRegistry(coreOperations, observationOperations);
const connector = createConnector({ registry, profile, authorization, credentials, rest: transport, graphql: transport, clock, cursorKey });
const session = sessionOf(profile, 'main', { isCurrent });
const { graph, rest } = openReader({ session, port: connectorPort(connector, profile, 'main'), clock });
const list = await graph.read('cf.worker.invocations', 'main-worker-api', { from, to });
```

- `session` is a `HostSession` from the authenticated host. It lists the permitted resources and is asked again before
  every request. An agent names an alias. It never sees or sends an identifier.
- `connectorPort` runs each read through the shared [connector](architecture.md). So its checks of authority, credential,
  scope and pace apply, and each read is in its audit log. This module has no other way out.
- There is no way to pass a query. The templates are in [`catalog.ts`](../observations/catalog.ts).

| Signal | Read | Source |
| --- | --- | --- |
| Requests, errors, CPU, memory | `cf.worker.invocations` | GraphQL |
| HTTP status by host | `cf.http.status` | GraphQL, sampled |
| Queue delivery failures | `cf.queue.delivery` | GraphQL |
| Queue backlog, hourly and now | `cf.queue.backlog_history`, `rest.backlog` | GraphQL, REST |
| D1 activity and size | `cf.d1.activity`, `cf.d1.storage` | GraphQL |
| KV operations | `cf.kv.operations` | GraphQL |
| AI Gateway requests and estimated cost | `cf.ai_gateway.usage` | GraphQL |
| R2 storage and operations | `cf.r2.storage`, `cf.r2.operations` | GraphQL |
| Workflow events, among them failures | `cf.workflow.events` | GraphQL |
| Builds, deployments | `rest.builds`, `rest.deployments` | REST |
| Log errors, traces | `rest.logErrors`, `rest.traces` | Telemetry counts, no event text |
| Billed cost | `rest.billing` | REST, alpha |

## What a value means

A value is `observed` or `unknown` with a reason. **Unknown is never zero.** If part of the data was seen, `lowerBound`
says how much.

| Situation | Answer |
| --- | --- |
| Nothing returned | `no_rows`. Idle, not collected and not permitted look the same |
| Some hours missing | `gaps`, with the sum of the others as the lower bound |
| Window ended less than 10 minutes ago | `unsettled` |
| No row for a label, such as `dlq` | Zero only if other rows exist and nothing was sampled |
| No log errors | Zero only if other events of the same Worker were stored, unsampled |
| Two numbers contradict each other, such as more errors than requests | `inconsistent`, for both numbers |
| AI Gateway usage at no cost | `cost_not_available`. Cached and unpriced requests look the same |

Percentiles cannot be added or averaged, so a longer window reports its worst hour as `max_of_buckets`.

**Versions.** `bindVersion` ties a window to one deployment, and only if one version had all traffic from start to end.
A window `[from, to)` holds its start and not its end. A deployment at `from` serves all of it, one at `to` serves
nothing of it, and one in between makes it `mixed_versions`.

The answer has `ref`, the version, and `since`, the start of its deployment. After A, B and A again there are three
deployments: evidence from the first A says nothing about the second one. `validatesCurrent` needs the live deployment.

Otherwise the window is `unbound`, with one of these reasons. Nothing is sorted, repaired or guessed.

| Reason | What it means |
| --- | --- |
| `mixed_versions` | A deployment lies inside the window |
| `split_traffic` | More than one version was served |
| `history_unknown` | Not read, not complete, or no deployment before the window |
| `history_outdated` | The list was read before the window ended (`readAt`) |
| `history_undated` | The list does not say when it was read, so a deployment in the window could be missing from it |
| `window_invalid` | The window has no valid time or no length |
| `history_malformed` | A time, a version or the list itself is broken, or a deployment is dated after the history was read |
| `history_unsorted` | Not newest first, so the first entry may not be the live one |
| `history_conflicting` | Two deployments at one instant, or a repeated occurrence reference |
| `traffic_invalid` | A share is not from 0 to 100, or they do not add up to 100 |
| `version_repeated` | One version twice in one deployment |

`rest.deployments` keeps a redacted occurrence reference. Repeated copies of one occurrence count once. Distinct
occurrences at one instant or conflicting records for one occurrence yield `inconsistent`.

**Cost.** A bill names a product and sometimes a zone, never a Worker. That cost stays `shared` until an owner approves
an attribution rule. The report lists every rule it did not use. The cost of a zone outside the session counts in the
total as `outsideMicros`, and no rule can hand it to a resource. `costAnomalies` uses a complete USD account bill and
a contiguous service baseline. A gap, changed attribution scope or credits leave that service unclassified through
`DAY_GAP`, `ATTRIBUTION_CHANGED` or `CREDITS_PRESENT`. A spike identifies a service and a daily amount.

**What is missing.** `coverageOf` compares the numbers you rely on with those that were read. The order of the readings
and the number of copies change nothing.

```ts
coverageOf([{ account: 'main', resource: 'site', environment: 'production', kind: 'worker', signal: 'worker.invocations', metric: 'errors', maxLagMs: 3 * HOUR }], observations, clock);
```

| State | Meaning |
| --- | --- |
| `current` | Observed, complete, and young enough |
| `stale` | Read too long ago, or about a window that ended too long ago |
| `unknown` | The newest reading has no number, is only partial, has unknown sampling, lies in the future, or has a broken time |
| `conflicting` | The newest window has readings that contradict each other or another number. `evidence` names them, and none is chosen |
| `missing` | Nobody read it for this account, alias, environment and kind |
| `ambiguous` | The request does not name one number, for example no environment |

`complete` is true only when every number is `current`. If windows of two lengths end together, both have to be known.
Name one with `windowMs`. Readings are indexed by series. Identical requests in the snapshot reuse one result.

**Moving from the earlier version.** Add `environment` and `kind` to each request. Without an environment the answer is
`ambiguous`, also when only one environment was read. Two states are new, so a `switch` over them needs two more cases.
Nothing is stored, so going back means reverting the commit.

**What contradicts itself.** `conflictsOf` finds numbers that cannot both be right: one window read twice with two
results, a lower bound above the value, parts above their total, and logs that show traffic the metric does not. It
corrects nothing. Errors that only the log shows are a `hint`, because a Worker can log an error that it handled.

**What cannot be read.** `UNSUPPORTED_SIGNALS` names each number that somebody will look for and that has no read: wall
time, visitor latency, failed D1 queries, Durable Objects, Vectorize, Hyperdrive, and buckets in a jurisdiction. Each
has a reason. Ask it before you take a missing number for good news.

**Before and after a release.** `compareRelease` uses only windows in which one version had all traffic, at least three
on each side. It never names the deployment as the cause. A history that contradicts itself gives `HISTORY_INVALID`.

| Reason | Meaning |
| --- | --- |
| `NOT_COMPARABLE` | Two accounts, environments, units, window lengths or sampling regimes, or windows that share some time |
| `HISTORY_NOT_ABOUT_THIS` | The history was read for another resource, or does not say for which. `rest.deployments` says it |
| `TOTALS_NOT_COMPARABLE` | One of the totals in `of` is about another resource, or does not contain the number |
| `EVIDENCE_CONFLICTS` | A window that would count has contradicting readings |

`pairProblem` decides whether one number may be divided by another: one resource, one window, one read, both sums, and
either one label of the same count or a pair such as errors and requests. `toReading` uses the same check.

## Readings that contradict each other

`examineReadings` returns the conflicts of `conflictsOf`, and also what it did not compare. The order of the readings
and the number of copies change nothing:

```ts
const zero = reading('requests', 0);           // read at 12:00
const later = reading('requests', 7);          // the same hour, read at 12:05
const events = reading('log_events', 40);      // the log of that hour

examineReadings([zero, later, events]);
examineReadings([events, later, zero, zero]);  // the same conflicts, and copies: 1
// conflicts: ONLY_LOGS_SHOW_TRAFFIC (zero, events) and READS_DIFFER (zero, later)
```

| Situation | Answer |
| --- | --- |
| A record arrives twice, word for word | One measurement. It is counted in `copies` |
| One identifier has two contents | `SAME_ID_DIFFERENT_CONTENT`. Nobody knows which record was meant |
| The same number is read again later with the same result | No conflict |
| Two exact reads differ, for example after a late event | `READS_DIFFER`. Both stay visible, and none is called right |
| Two totals of one read differ | `READS_DIFFER`. `PARTS_ABOVE_TOTAL` only if the parts exceed every total |
| A sampled number differs from another | No conflict, because an estimate changes |
| A sampled, partial or sampling-unknown zero beside a log with events | A `hint`. Only a complete, unsampled zero can contradict traffic in the log |
| The value is unknown | Never zero. Its lower bound can contradict a smaller exact value, and it is not added to the parts |
| Another account, resource, kind, environment or hour | Never compared, however similar the name |
| Another unit, or another way of adding up | `UNITS_MIXED` in `setAside`. Each unit is compared only with itself |
| A value, window or sampling that makes no sense | `VALUE_INVALID`, `WINDOW_INVALID` or `SAMPLING_INVALID` in `setAside` |

The version 3 identifier covers account, environment, resource kind and alias. For older records see
[stored observations](stored-observations.md).

**Size.** `examineReadings` compares one place at a time: one resource of one environment in one window. While it works it
holds the list it was given, a small index of identifiers, and the lists of the largest place. Then come the answers, and a
conflict names every reading it rests on. The time grows with the number of readings, and sorting the answer adds little.

`examineStream` takes readings that are not all in memory, one after another. All readings of one place have to follow
each other. It holds one place and the index. Only if an identifier comes back in another place does it open the source a
second time. A digest over the full input sequence checks that both passes read the same snapshot, including rows unrelated to the collision. The answer is that of `examineReadings`, or it is `partial`, with what was found and one of these reasons:

| Reason | When |
| --- | --- |
| `NOT_GROUPED` | A place came back after another one. Sort the source by resource and window |
| `TOO_MANY_HELD` | One place has more than `maxHeld` readings (50,000), or as many texts came back elsewhere |
| `TOO_MANY_INDEXED` | More than `maxIndexed` identifiers and places (1,000,000) |
| `SOURCE_CHANGED` | The second pass over the source gave something else |

`partial` is not good news: what was not compared is unknown.

Medians of nine processes each, Node 22.24, one shared Xeon at 2.1 GHz with four cores, 50,000 synthetic readings. The
version before is commit `bc0f139`. All three gave the same digest for every row, and for 1,000 and 10,000 readings:

| Readings | Time before and now | 95% of runs, before and now | Extra memory at the peak, before and now | As a stream | Output |
| --- | --- | --- | --- | --- | --- |
| all in one hour | 323 and 295 ms | 347 and 333 ms | 41 and 26 MiB | 768 ms, 96 MiB | 1.7 MiB |
| ten, repeated | 833 and 860 ms | 855 and 914 ms | 8 and 9 MiB | 1,305 ms, 69 MiB | nothing |
| half of them lower bounds | 300 and 264 ms | 310 and 273 ms | 33 and 20 MiB | 696 ms, 88 MiB | 2.4 MiB |
| 5,000 hours | 389 and 244 ms | 501 and 268 ms | 87 and 9 MiB | 605 ms, 27 MiB | nothing |
| 2,084 hours, two environments, every contradiction | 505 and 368 ms | 532 and 379 ms | 88 and 11 MiB | 1,017 ms, 25 MiB | 1.4 MiB |

The memory of the first two columns does not contain the list of readings. A stream makes its readings while it runs, so its
time and memory contain them. It helps with many windows and does not help when one place holds everything. In a heap of
24 MiB, 60,000 readings of the last kind go through the stream, and the list alone does not fit.

Repeat it with `node packages/cloudflare-connector/testing/conflict-bench.ts <shape> [another conflicts.ts]`.

## For the incident engine (#29)

`toReading` turns the error rate, the backlog or the age of the oldest message into the record of
[#69](https://github.com/AxalNetwork/model/pull/69), `axal.operational-observation/1`. Unknown values keep their gap. A
reading about a mixed or unknown version carries an unknown status. Development and shared resources cannot be mapped
by this service adapter. `toReadings` returns readings in a deterministic order, deduplicates replayed readings and
marks any reading affected by a contradiction as unknown. An incomplete unversioned record supplies an unknown gap
without certifying health. Error-rate evidence digests include both the numerator and
its matched denominator.

### Session 17 handoff

- Import `reconcile`, `coverageOf`, `compareRelease` and `toReadings` from `observations/index.ts`. Pass an explicit
  resource scope and pinned history. Check `withheld`, partial stream results, coverage state and comparison reasons
  before attempting incident recovery. Callers supply the service and served commit mapping from their reviewed release evidence.
  Resource observations carry a release link only when the history names the same Worker, account and environment.
- Import `assessPosture` and `compareScans` from `posture/index.ts` for severity, state, redacted resource reference,
  section digest and proposed read-only follow-up. Matching zone names can have different connector scope digests.
- The synthetic rehearsal preserves the unread hour and records recovery after later healthy readings. The output is
  suitable for checking the incident-engine interface and remains author evidence.

```bash
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts packages/cloudflare-connector/testing/incident-receipt.ts
```

## Paging and budgets

The GraphQL API has no cursors. Cloudflare's example filters each sort field separately, which can skip rows. Here a
full page is cut in half by time and read again, so each row comes back once.

Cloudflare allows 300 GraphQL queries and 1,200 API requests in five minutes for a whole user. The default budget takes
a fifth, because StudioOS shares the account. A 429 stops all reads for the time the service asks, or five minutes.
Before the first row request the reader checks that the budget can cover the window.

## Refusals

| Code | When |
| --- | --- |
| `SCOPE_DENIED` | The alias is unknown, of another kind, or outside the session. All three look alike |
| `SCOPE_REVOKED` | The session ended, also in the middle of a read |
| `SCOPE_INVALID` | The host's grants contradict each other |
| `TEMPLATE_UNKNOWN` | No such read |
| `WINDOW_INVALID` | Not aligned to the hour, in the future, empty, or longer than the data is kept |

## Recovery

A read changes nothing, so it can be repeated. After `rate_limited` or `budget_exhausted`, wait and read again. After
`transport_failed`, the lower bound stays usable. After `foreign_rows` or `malformed`, stop: Cloudflare's answer no
longer matches the template, and the template needs a review.

## Evidence

`npm test` runs these. To run them alone:

```sh
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test "packages/cloudflare-connector/observations/test/*.test.ts"
```

The issue's gate, on two synthetic accounts that share a hostname, a Worker name and a gateway name:

| Gate | Needed | Measured on the mock |
| --- | --- | --- |
| Cases | 100 | 130 |
| Permitted rows recovered once | all | 1,958 of 1,958 |
| Rows of the other account, writes | 0 | 0 and 0 |
| Correct read and target | 98% | 108 of 108 |
| Configuration answers | 95% | 20 of 20 |
| Requests for the other account refused before sending | | 22 of 22 |

"Correct read" starts from a structured request. Turning a sentence into a request is not measured here. The author
also wrote these cases, so an independent grader still has to confirm them. This gate ran over a plain port.
`observations/test/connector.test.ts` repeats the main reads and the refusals over the real connector with its mock.

## Not covered

- **Logs and traces give three counts:** all events, events with an error, and events of a trace. A count of an
  unfinished run is unknown. Durations of traces are not read.
- An account that returns fewer than 1,000 rows at once. The connector's document has a fixed limit.
- Resources that a profile opens with `*`. List them by name.
- Every product is unverified until a real account is read under its own approval.
- `datetimeHour`, the trace filter and the CPU unit are not stated on the linked pages. Each has a caveat code. The R2 page does not list the hour either.
- Cloudflare's page names the backlog dataset both `queueBacklogAdaptiveGroups` and `queuesBacklogAdaptiveGroups`.
- Durable Objects and AI Gateway tokens have no template. A bucket in a jurisdiction can be read over a plain port, and
  not through the connector, which cannot name it yet.
- **A count of none is often unknown.** Most datasets do not say whether they were sampled. So without a failure the count
  of failures is `no_rows` and not zero, and no rule calls it normal.
- Billing covers pay-as-you-go accounts only, and leaves out plan fees.
- Settle times (10 minutes for metrics, 2 days for billing) are our assumptions.
