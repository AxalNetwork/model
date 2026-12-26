# Inventory

**Status:** proposed. Issues #33 and #66.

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
| `edges` | bindings, routes, custom domains, consumers and which Worker implements what. `state` is `resolved`, `outside` (of another project) or `configured`: the settings name it, but it is not proven. `to` is then empty or the only candidate |
| `sources` | every read, with time, digest and audit receipts |
| `gaps` | what could not be read, and why |
| `coverageGaps` | what was never asked: R2 jurisdictions outside the profile, and bindings of products without an operation |
| `conflicts` | a resource of the profile that Cloudflare does not list, a broken reference, or a duplicate |
| `staleSources` | the reads that are older than you allow. Read again before you decide on them |
| `contentDigest` | equal for two reads of the same state, whatever the page size |

## Limits

- **A `configured` edge is no proof** that the resource exists. Read the list first.
- **A bucket binding without a jurisdiction** is `resolved` only after every jurisdiction was read and one bucket
  has the name. Before that it is `configured`.
- **A page that comes twice** ends the read with the gap `RESPONSE_MALFORMED`.
- **It is no snapshot.** Cloudflare offers none over several products. A change during the read can show up
  as a conflict. Read again before you act on one.
- **A gap is not an empty list.** `reconcile` reports such resources as `unavailable` and never as `missing`.
- **`complete` means that every allowed read was finished.** Look at `coverageGaps` too before you say that
  something does not exist. A jurisdiction outside the profile is not probed, so nothing is known about it.
- **R2 is read once for each allowed jurisdiction.** A bucket outside `default` has the id
  `<target>/r2/<jurisdiction>:<name>`.
- Hyperdrive, Pipelines and Secrets Store have no operation. Their bindings give a coverage gap with name and
  type, and no edge.
- Large accounts take many requests: about two for each Worker and zone, and one for each queue.

## Recovery

After `RATE_LIMITED`, `AUTHORITY_ENDED` or `CANCELLED`, the read stops and the rest becomes gaps. Fix the
cause and read again from the start. A partial inventory is never continued, because its parts would have
different ages.
