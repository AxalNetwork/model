# Cloudflare integration

**Nothing is connected.** This folder describes how engineering metadata could one day reach Cloudflare,
and why most of it should not yet. The code in [`src/coordination/`](../../src/coordination/README.md)
runs against offline stand-ins. Issue #15.

- [decisions.md](decisions.md): adopt, defer or reject, for each service
- [inventory.md](inventory.md): what StudioOS declares today, and what is unknown

## Three ways to coordinate

| | Local only | Local, with a remote copy | Remote coordinator |
| --- | --- | --- | --- |
| Who holds the truth | SQLite on the machine | SQLite on the machine | Cloudflare |
| Works offline | Yes | Yes, the copy falls behind | No |
| Several people see progress | No | Yes | Yes |
| New attack surface | None | One signed intake route, one database, one bucket | All of that, plus execution |
| Failure costs | One machine | A late copy | All work stops |
| **Choice** | **Now** | Later, if a second person needs it | Not planned |

The remote copy is a display. Nothing on this side reads it back as permission or as state.

## Evidence required to revisit the decision

Keep coordination local while the operator, planner and authority are on one machine. Consider a remote copy only when
an identified second operator needs progress or receipts while that machine is unreachable, and the owner has recorded
the acceptable delay, approved disclosure, retention, recovery window and operating budget for that use.

| Need | Smallest option to evaluate | Evidence before any live approval |
| --- | --- | --- |
| A second operator needs status | One authenticated intake route and an isolated display store for opaque events | Measure the local handoff delay first. Bound intake and replay, prove signed authority is checked again after a delay, and test that a copied status cannot authorize a task. |
| A second operator needs reduced receipts | Add a private create-only object store in the approved engineering scope | Estimate bytes retained, writes, reads, reconciliation and expiry. Exercise digest mismatch, deletion, withdrawals and restoration of both metadata and receipts. |
| Intake needs to buffer bursts | Add a queue only if direct intake with retry and a local outbox misses the agreed reporting target | Measure burst volume, retries, duplicates and the dead-letter workload. Require namespaced routing, idempotency, bounded replay and a tested retention-gap recovery. |
| Several machines need a shared writer lease | Evaluate a Durable Object only after shared ownership is an approved requirement | Measure lease contention and the failure window. Prove fencing, per-effect authorization and reconciliation independently. |
| A genuinely remote job needs checkpoints | Evaluate Workflows only for an explicitly approved remote workload | Identify replay boundaries, step effects, retention and recovery costs. Keep local authority rechecks at every effect. |

Estimate provider cost from observed message deliveries and retries, database operations, retained object bytes and operations,
plus the operating time for alerts and reconciliation. The local fixtures exercise behavior. They supply no billable rates,
provider throughput, deployment state, access roster or residency guarantees. [Current configuration audit](inventory.md) · [Service decisions and limits](decisions.md)

## How the copy would work

```mermaid
flowchart LR
  subgraph machine [This machine: authority]
    P[Planner events] --> O[Outbox]
    D[Decisions] --> S{Kill switch}
    S --> O
  end
  O -- signed envelope --> H[Intake route]
  H --> I[Inbox]
  H -. optional buffer .-> Q[Queue]
  Q --> I[Inbox]
  O -- create if absent --> R[(Private R2)]
  subgraph remote [Separate engineering account scope: evidence]
    H
    Q
    I --> M[(Engineering D1)]
    R
  end
  Q -- bounded retries --> X[Dead letters]
```

- **What crosses:** an opaque task alias, a revision, a state, the approval digest, an expiry and a
  pointer to a reduced receipt. No contract has a field that accepts free text, and a test enforces that.
- **What never crosses:** source, prompts, model output, paths, names, error messages, embeddings.
- **Two planes:** authority and evidence are separate databases. Opening one as the other fails.
- **Off by default:** a decision enables one exact config until it expires. Anyone can stop it, and an
  approval older than the stop, or than the active config, cannot bring anything back.

## When things go wrong

| Event | Result |
| --- | --- |
| Same message twice | Recognised by id and digest, applied once |
| Same revision, other digest | The task's stream stops until a decision resumes it |
| Messages out of order | Retried, then dead letters. A decision can replay up to 100 named messages, once |
| Approval revoked or expired | Refused by the sender and by the receiver. Replay does not help |
| Queue or bucket down | Local work continues. Sending waits 1 s, then doubles up to 5 minutes |
| Queue drops a message at its retention limit | `compare` finds it and `repair` sends it again |
| Object changed | The digest check fails, the receipt is quarantined |
| Receipt revoked while locked | Unreadable through this code at once. The bytes stay until the lock ends |
| Rollback | Stop, withdraw unsent messages, sweep the bucket. A message already on its way is recorded as sent. Local records do not change |

## Can R2 keep a receipt immutable?

Cloudflare documents these controls and their limits:

| Control | Stops overwrite | Stops delete | Limit |
| --- | --- | --- | --- |
| Create only if absent (`If-None-Match: *`) | Yes, for writers that use it | No | Another writer can omit the condition |
| [Bucket lock rule](https://developers.cloudflare.com/r2/buckets/bucket-locks/) | Yes | Yes | An administrator can remove the rule |
| [Object versions](https://developers.cloudflare.com/r2/api/s3/api/) | – | – | R2 does not implement S3 versioning or S3 Object Lock |
| Key and index hold the SHA-256 | Detects it | Detects it | Detection only, and only if the index is kept elsewhere |

The design uses all three that exist, and keeps the index in a separate place. **A lock also blocks
deletion after a revocation**, so nothing that a source owner could withdraw may go into a locked
bucket. An owner must establish that reduced receipts under consideration for locking are eligible for the full lock period.
Receipts with withdrawal obligations need an unlocked retention and removal procedure.

## Before any pilot

A pilot needs a separate StudioOS owner decision. It must name the account, region, budget, people with
access and retention period. The implementer must then replace the stand-ins, and repeat the tests in
`coordination.test.ts` against the real services. The stand-ins copy documented behaviour, not measured behaviour.

### Offline verification

```sh
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test src/coordination/*.test.ts
```

The tests cover all cloud adapters disabled, stale and withdrawn authority, duplicates and digest conflicts, out-of-order
delivery, storage outage, expiry, bounded replay and namespace separation. The disabled test runs local planning with
empty mock sinks. These cases are useful prerequisites to a provider decision. A provider pilot still requires separate
authorization and evidence on the exact approved scope.
