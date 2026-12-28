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
| `assessChanges(before, after, { clock, second })` | what those differences mean, and which removals are confirmed |
| `changeRecords(report, aliasOf)` | the same as portable records for `surroundings` in [automation](automation.md). `aliasOf` names the account, the resource and the environment |
| `reconcileBindings(intended, inventory)` | whether each binding of a Wrangler file is the one that Cloudflare has |

They are exported by `inventory/index.ts`. Each one separates "no" from "not known":

- `impactOf` names its doubts in `open`. With a doubt, read the list as "at least these". A profile always
  names its zones, so a Worker always has the doubt `ZONES_OUTSIDE_PROFILE`.
- `unreferenced` is about bindings only. The resource can still be used over an API or S3. It is a question
  for the owner and **no reason to delete anything**.
- `compareInventories` puts a list that one side did not read, or read with another scope, under `unknown`, and never
  under `removed`. `removed` is an observation of one read. Only `assessChanges` can confirm it.
  Inventories of two projects, or read with two versions of the contract, are refused.
- `reconcileBindings` says `resource_unproven` where the type is right and the resource could not be read.

## Is it really gone?

A list without a resource proves little: the permission may have ended, a page may have failed, or somebody deployed in
between. `assessChanges` compares two inventories and, for a removal, wants a second later read of the same scope.

```ts
const report = assessChanges(baseline, now, { clock, second: later });
```

| Class | Meaning | Next step |
| --- | --- | --- |
| `added` | The earlier read asked for it and did not find it | none |
| `changed` | Fields differ. `RENAMED` and `REPLACED` compare provider ids | none |
| `removal_candidate` | One read did not list it. `reasons` says what is missing for more | read again |
| `confirmed_missing` | Two complete, fresh reads of the same scope did not list it | a person decides |
| `coverage_lost` | This session cannot see it now. Nothing is known about it | read again, or ask for access |
| `conflicting` | The reads contradict each other or themselves | look at both reads |
| `unknown` | The two reads asked different questions | read again |

A removal is confirmed only if all of this is true. Otherwise the report gives the reason.

| Situation | Answer |
| --- | --- |
| No second read, or one less than a minute later | `NO_SECOND_READ`, `SECOND_READ_TOO_SOON` |
| Any allowed read of the target failed, also one page of one list | `READ_INCOMPLETE`, or `LIST_NOT_READ` for its own list |
| A read is older than an hour (`maxAgeMs`) | `READ_STALE` |
| A Worker changed or was deployed while the target was read | `CHANGED_DURING_READ` |
| The profile, the grant or the jurisdictions of a read differ | `OUT_OF_SCOPE`, `NOT_GRANTED`, `SCOPE_CHANGED`, `SECOND_READ_COULD_NOT_LOOK` |
| The alias points to another account, or nobody read the account | `ACCOUNT_CHANGED`, `ACCOUNT_NOT_PROVEN` |
| The environment differs | `ENVIRONMENT_CHANGED` |
| Something still names the resource | `STILL_REFERENCED`, as `conflicting` |
| It is there again in the second read, or was there in one read only | `CAME_BACK`, `ONLY_IN_ONE_READ`, as `conflicting` |

- **Names that the session may not see now are left out.** The report gives their number by kind. This covers a revoked
  grant, a smaller profile and a permission that ended during the read. References to such a resource are counted too.
- **`scopes` in the inventory (schema 1.4.0)** has the environment, the allowed names, the operations and a digest of
  the account record for each target. An inventory of an older schema cannot be compared. Read a new one.
- **The account is known by its name, type and creation date only**, because its id never leaves the connector. Two
  accounts that agree in all three look the same.
- An inventory whose content does not match its digest is refused (`INVENTORY_INVALID`), and so are two that share a read
  (`INVENTORIES_NOT_INDEPENDENT`). A digest is no signature: it finds mistakes, and not somebody who recomputes it.
- `references` keeps `resolved` and `configured` apart. `unsupported` counts bindings that nobody can check.
- Nothing is ever deleted, imported or repaired from a report.

**To start a new baseline**, read a complete inventory (`complete: true`), check it with the owner, and keep it as
`before`. Do this after every wanted change of the profile, the grant or the jurisdictions. Do not take a read with
gaps as a baseline: what it missed would show up as `unknown` later.

A pair with 10,000 generated resources and 8,000 references took about 0.12 seconds with `compareInventories` on one
machine, and 10 seconds before each reference was grouped only once. A test counts the work instead of the time.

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
