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
| `coverage` | one row for each kind of resource: whether it was read, how many reads that took and how many items were found |
| `conflicts` | a resource of the profile that Cloudflare does not list, a broken reference, or a duplicate |
| `staleSources` | the reads that are older than you allow. Read again before you decide on them |
| `contentDigest` | equal for two reads of the same state, whatever the page size |

## Coverage of each kind

No kind is left out. A kind that could not be read has a row that says why, and `found` is then empty and
not zero.

| `state` | Meaning | What to do |
| --- | --- | --- |
| `read` | every read was finished | |
| `partial` | some were finished. `found` counts what was seen | read again |
| `failed` | none was finished | read again. `codes` has the reason |
| `denied` | the credential, its permission or the plan does not allow it | ask the owner of the credential |
| `not_granted` | this session may not use the operation | ask for a grant |
| `not_in_profile` | the project names no such resource. For R2: the jurisdiction is not allowed, and was not asked | change the profile, if the project needs it |
| `not_asked` | it needs an option, such as `deployments: true` | |
| `unsupported` | the connector has no operation for the product. `found` counts the bindings that name it | |

These kinds have a row: account, zone, DNS record, Worker, binding, schedule, route, custom domain,
deployment, D1, KV, R2 (one row for each jurisdiction), queue, queue consumer, Durable Object, Vectorize,
AI Gateway, Workflow and container. Hyperdrive, Pipelines, Secrets Store, Analytics Engine, dispatch
namespaces, mTLS certificates and Pages are `unsupported`.

## Relationships and changes

| Function | Answers |
| --- | --- |
| `impactOf(inventory, id)` | what needs this resource, directly or through others |
| `unreferenced(inventory)` | which resources no Worker is bound to |
| `compareInventories(before, after)` | what was added, removed or changed between two reads |
| `reconcileBindings(intended, inventory)` | whether each binding of a Wrangler file is the one that Cloudflare has |

They are exported by `inventory/index.ts`. Each one separates "no" from "not known":

- `impactOf` names its doubts in `open`. With a doubt, read the list as "at least these". A profile always
  names its zones, so a Worker always has the doubt `ZONES_OUTSIDE_PROFILE`.
- `unreferenced` is about bindings only. The resource can still be used over an API or S3. It is a question
  for the owner and **no reason to delete anything**.
- `compareInventories` puts a list that one side did not read under `unknown`, and never under `removed`.
  Inventories of two projects, or read with two versions of the contract, are refused.
- `reconcileBindings` says `resource_unproven` where the type is right and the resource could not be read.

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
  type, and no edge. #66 keeps them that way: their ids and names are not read.
- Large accounts take many requests: about two for each Worker and zone, and one for each queue. `deployments: true` adds at least one for each Worker.

## Recovery

After `RATE_LIMITED`, `AUTHORITY_ENDED` or `CANCELLED`, the read stops and the rest becomes gaps. Fix the
cause and read again from the start. A partial inventory is never continued, because its parts would have
different ages.
