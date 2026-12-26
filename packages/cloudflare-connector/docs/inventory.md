# Inventory

**Status:** proposed, mock-only. Issues #33 and #66.

`readInventory` reads everything a project may see and joins it to a graph. It uses the connector like any
other client and so has no extra access.

```ts
import { readInventory, reconcile } from '../packages/cloudflare-connector/index.ts';

const inventory = await readInventory(connector);
if (!inventory.complete) report(inventory.gaps);
const { missing, unavailable, unexpected } = reconcile([{ target: 'main', kind: 'worker', name: 'api' }], inventory);
```

| Part | Meaning |
| --- | --- |
| `nodes` | account, zones, Workers, databases, buckets and so on, each with its source and last change |
| `edges` | bindings, routes, custom domains, consumers and which Worker implements what. See the states below |
| `sources` | every read, with time, digest and audit receipts |
| `gaps` | what could not be read, and why |
| `conflicts` | a resource of the profile that Cloudflare does not list, a broken reference, or a duplicate |
| `staleSources` | the reads that are older than you allow. Read again before you decide on them |
| `contentDigest` | equal for two reads of the same state, whatever the page size |

## R2 jurisdictions

A bucket name can exist once in each jurisdiction, so the node is `<target>/r2/<jurisdiction>/<bucket>`. The owner of an
account says which jurisdictions may be read:

```ts
await readInventory(connector, { r2Jurisdictions: { main: ['default', 'eu'] } });
```

| Jurisdiction | Result |
| --- | --- |
| Allowed and read | nodes |
| Not allowed | gap `NOT_AUTHORIZED`. Nothing is sent |
| Allowed, but the connector cannot ask for it | gap `NOT_DISCOVERED` |
| Refused, rate limited or broken off | gap with the error. A part of a list is not used |
| The answer holds buckets of another jurisdiction | gap `RESPONSE_DRIFT` |

An inventory with R2 is therefore `complete` only when all five were read. A named bucket is
`MISSING_FROM_PROVIDER` only then as well. The connector's `r2.list` has no `jurisdiction` input yet, so today
only `default` can be read. The tests use a stand-in for that input.

## State of an edge

| State | Meaning |
| --- | --- |
| `resolved` | the other end was read |
| `outside` | it belongs to another project, so `to` is null |
| `configured` | the settings name it and nobody has seen it. `to` is null, or the only candidate |

Hyperdrive, Pipelines, Secrets Store and other kinds without a node give a `configured` edge with the type, and the
gap `UNSUPPORTED_BINDING`. A binding type that is new to this package is treated in the same way.

## Limits

- **It is no snapshot.** Cloudflare offers none over several products. A change during the read can show up
  as a conflict. Read again before you act on one.
- **A gap is not an empty list.** `reconcile` reports such resources as `unavailable` and never as `missing`.
- The connector does not return the jurisdiction of a bucket binding yet. A binding whose name fits several buckets
  stays `configured`, with no guess.
- Large accounts take many requests: about two for each Worker and zone, and one for each queue.

## Recovery

After `RATE_LIMITED`, `AUTHORITY_ENDED` or `CANCELLED`, the read stops and the rest becomes gaps. Fix the
cause and read again from the start. A partial inventory is never continued, because its parts would have
different ages.
