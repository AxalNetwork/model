# Inventory

**Status:** proposed. Issue #33.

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
| `edges` | bindings, routes, custom domains, consumers and which Worker implements what. `to: null` is a resource of another project |
| `sources` | every read, with time, digest and audit receipts |
| `gaps` | what could not be read, and why |
| `conflicts` | a resource of the profile that Cloudflare does not list, a broken reference, or a duplicate |
| `staleSources` | the reads that are older than you allow. Read again before you decide on them |
| `contentDigest` | equal for two reads of the same state, whatever the page size |

## Limits

- **It is no snapshot.** Cloudflare offers none over several products. A change during the read can show up
  as a conflict. Read again before you act on one.
- **A gap is not an empty list.** `reconcile` reports such resources as `unavailable` and never as `missing`.
- **R2 shows the default jurisdiction only.** Buckets in other jurisdictions appear in no list and give no
  gap. A bucket named in the profile gives `MISSING_FROM_PROVIDER`.
- A binding of a kind that is not in the graph, such as Hyperdrive, stays visible as an attribute of its Worker.
- Large accounts take many requests: about two for each Worker and zone, and one for each queue.

## Recovery

After `RATE_LIMITED`, `AUTHORITY_ENDED` or `CANCELLED`, the read stops and the rest becomes gaps. Fix the
cause and read again from the start. A partial inventory is never continued, because its parts would have
different ages.
