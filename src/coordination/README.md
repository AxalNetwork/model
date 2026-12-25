# Coordination

Reports task states to a remote copy, if a person ever allows one. It is off by default, sends nothing
today, and grants nothing. The design is in [`docs/cloudflare/`](../../docs/cloudflare/README.md). Issue #15.

```ts
import { AuthorityLedger, compare, EvidenceStore, Inbox, mirrorPlan, Outbox } from '../coordination/index.ts';
```

| File | Does |
| --- | --- |
| `authority.ts` | Current approvals and the kill switch. Its own database |
| `mirror.ts` | Turns the planner's event log into envelopes |
| `outbox.ts` | Stores messages with the change they report, then sends them in order |
| `intake.ts` | Proves who sent a body, with Ed25519 |
| `inbox.ts` | Applies each revision once, or stops the task's stream |
| `evidence.ts` | Create-only receipts with retention, revocation and tombstones |
| `recovery.ts` | `compare`, `repair` and bounded `replay` |
| `doubles.ts` | Offline Queue, bucket, fence and checkpoint. For tests and drills, not exported |

The schemas are in `contracts/coordination/`, with one example each in `fixtures/coordination/`.

Decision actions: `coordination.enable`, `coordination.replay` and `coordination.resume`.

## Limits

- Ports for real services do not exist. Adding one is a separate decision.
- A digest hides content but confirms a guess: someone who already has the exact input can recognise it.
- The alias salt must stay on this machine. If it is lost, new aliases do not match old ones.
- An envelope that expired in the outbox stays blocked. Resume the stream at a newer one.
- `mayDecide` and `isAuthentic` come from #4. Until then, tests use synthetic ones.
