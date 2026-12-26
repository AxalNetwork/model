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

## How the copy would work

```mermaid
flowchart LR
  subgraph machine [This machine: authority]
    P[Planner events] --> O[Outbox]
    D[Decisions] --> S{Kill switch}
    S --> O
  end
  O -- signed envelope --> H[Intake route]
  H --> Q[Queue]
  Q --> I[Inbox]
  O -- create if absent --> R[(Private R2)]
  subgraph remote [Separate engineering account scope: evidence]
    H
    Q
    I --> M[(Engineering D1)]
    R
  end
  Q -- 3 retries --> X[Dead letters]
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

Not alone. Checked in the Cloudflare documentation on 2026-12-24:

| Control | Stops overwrite | Stops delete | Limit |
| --- | --- | --- | --- |
| Create only if absent (`If-None-Match: *`) | Yes, for writers that use it | No | Another writer can omit the condition |
| [Bucket lock rule](https://developers.cloudflare.com/r2/buckets/bucket-locks/) | Yes | Yes | An administrator can remove the rule |
| [Object versions](https://developers.cloudflare.com/r2/api/s3/api/) | – | – | R2 does not implement S3 versioning or S3 Object Lock |
| Key and index hold the SHA-256 | Detects it | Detects it | Detection only, and only if the index is kept elsewhere |

The design uses all three that exist, and keeps the index in a separate place. **A lock also blocks
deletion after a revocation**, so nothing that a source owner could withdraw may go into a locked
bucket. Reduced receipts qualify. Source evidence does not.

## Before any pilot

A pilot needs a separate StudioOS owner decision. It must name the account, region, budget, people with
access and retention period. The implementer must then replace the stand-ins, and repeat the tests in
`coordination.test.ts` against the real services. The stand-ins copy documented behaviour, not measured behaviour.
