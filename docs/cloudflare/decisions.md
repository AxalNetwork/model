# Service decisions

**Status:** local only. Independent review is pending. The [configuration audit](inventory.md) refreshes StudioOS to
`1e725ff4818fa9daed43213678aae84f100f3812`. The linked Cloudflare limits describe provider behavior; the offline tests
do not establish deployment, residency or price.

*Adopt* means the pattern is built here and runs offline. It does not approve a cloud resource. *Defer*
names what must be true first. *Reject* means do not use it for engineering coordination.

| Service | Verdict | Why | Evidence | Owner |
| --- | --- | --- | --- | --- |
| **Local SQLite** | Adopt | Holds the truth. Everything works without a network | `coordination.test.ts`: planning completes with every remote service off | S01 |
| **Hono intake route** | Defer | A separate Worker with signed intake. Not a new route in the product Worker, which also serves customers | `verifyIntake` tests; `wrangler.toml` names one product Worker | StudioOS owner |
| **D1, separate database** | Defer | Fits the evidence index. Needs a second reader first. Set any required jurisdiction at creation and review Worker access separately | [Jurisdictions](https://developers.cloudflare.com/d1/configuration/data-location/) | StudioOS owner |
| **D1 `studioos-db`** | Reject | Customer data. An engineering fault must not reach it | `wrangler.toml`, `[[d1_databases]]` | S01 |
| **R2, separate private bucket** | Defer | Fits approved reduced receipts with create-only writes. Use a lock rule only after review of withdrawal and retention duties | [README](README.md#can-r2-keep-a-receipt-immutable) | StudioOS owner |
| **R2 product buckets** | Reject | They hold identity documents, exports and backups | `wrangler.toml`, `[[r2_buckets]]` | S01 |
| **Queues** | Defer | Buffer the remote copy only if direct intake and the local outbox miss an approved reporting target. The inbox handles repeatable, unordered delivery | [Delivery](https://developers.cloudflare.com/queues/reference/how-queues-works/), [limits](https://developers.cloudflare.com/queues/platform/limits/) | StudioOS owner |
| **Durable Objects** | Defer | Only if writers on several machines must share a lease. One machine needs only the local lease | [Consistency](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/); StudioOS `WorkGraphLease` says it grants no edit permission | StudioOS owner |
| **Workflows** | Defer | Only for long remote jobs with several steps. None exist. State is deleted after a set period, so an old run must be reconciled, not restarted | StudioOS keeps 7 days after success and 30 after an error | StudioOS owner |
| **Vectorize** | Defer | Embeddings stay local. Needs a rights review and an isolation test for each source. A namespace is a query filter, so a forgotten filter mixes sources | [Namespaces](https://developers.cloudflare.com/vectorize/best-practices/insert-vectors/) | S02, then StudioOS owner |
| **KV** | Reject | A change can take 60 seconds or more to be seen, so a revoked approval could still pass. Reads and writes cannot be one step | [Consistency](https://developers.cloudflare.com/kv/concepts/how-kv-works/) | S01 |
| **Workers AI, AI Gateway** | Reject | Sends prompts and source to a hosted model. Any use needs the escalation decision in #25 | Programme rule: no hosted model calls | Programme owner |
| **Agent runtime in StudioOS** | Reject | It runs customer agents with their own permissions and budget. It also uses `off` and `manual` settings that this project must not change | `AGENT_ENGINE`, `AGENT_AUTONOMY` in `wrangler.toml` | S01 |
| **Tail Worker, logs, traces** | Reject | They carry raw product events. The archive's retention field is only a hint | `cloudflare-worker-tail/README.md` | S01 |
| **Analytics Engine** | Reject | Nothing here needs product traffic data | `wrangler.toml` | S01 |
| **Containers, Browser, Images, Stream** | Reject | No coordination use. Execution stays in the local sandbox (#16) | `wrangler.toml` | S01 |
| **`cloudflare-archive-observer`** | Reject | A disabled candidate with no resources. It watches the tail archive, which is excluded | Its README | S01 |
| **`engineering-notifications`, `engineering-slack`** | Reject | Not running, so nothing may depend on them. Reconsider if the StudioOS owner turns them on | [inventory.md](inventory.md#disabled-candidates) | S01 |

## Queue, Durable Object or Workflow?

| Workload | Use | Why |
| --- | --- | --- |
| Report a state change | Queue | Each message stands alone and can repeat |
| Decide who may write now | Durable Object, or the local lease | One place must answer one caller at a time |
| Run several remote steps, some with side effects | Workflow | Finished steps are not repeated |
| Decide what is allowed | None of them | Decisions stay local |

None of them gives exactly-once effects. Each needs a stable id, a digest and a reconciliation path.
