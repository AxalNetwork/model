# What StudioOS declares

Read `CLAUDE.md`, `AGENTS.md` and the six references on #15 at StudioOS `1e725ff4818fa9daed43213678aae84f100f3812`.
Relative to `3623f3b15ad60125d276023c5792a72af5f82527`, the Worker entry point and agent queue handler changed.
`wrangler.toml`, the task Workflow, the tail README and the archive observer README have identical blobs.
The current Worker dispatches the agent queue and its dead-letter consumer. The queue handler distinguishes retry,
throttle re-send and acknowledgement. These are product-owned behaviors in both environments.
[Current StudioOS source](https://github.com/AxalNetwork/StudioOS/tree/1e725ff4818fa9daed43213678aae84f100f3812)

**This is configuration, not proof of deployment.** The live account was not queried. For every row
these are **unknown**: whether it is deployed as written, its region, its current size, its cost and who
has access. All rows belong to the StudioOS owner.

## Storage

| Binding | Resource | Used for | Declared limits or retention |
| --- | --- | --- | --- |
| `DB` | D1 `studioos-db` | Product records | None declared |
| `TOKENS` | KV | Sessions, short caches | Set for each key in code |
| `RATE_LIMITS` | KV | Rate limits, stop and breaker flags | Set for each key in code |
| `OAUTH_KV` | KV | OAuth clients and grants | Not declared |
| `FILES` | R2 `studioos-files` | Identity documents | None declared |
| `PUBLICATIONS` | R2 `studioos-publications` | Exports | Links expire after 24 h; objects: none declared |
| `BACKUPS` | R2 `studioos-backups` | Daily D1 and KV copies | A comment says 365-day lock and 30-day tiering, set in the dashboard. **Not verified** |
| `COMPANY_LOGOS` | R2 `studioos-company-logos` | Logos | None declared |
| `VECTORIZE` | `axal-search` | Dashboard search, 768 dimensions | None declared |
| `DECK_QUOTES` | `axal-deck-quotes` | Consented quotes, 1024 dimensions | None declared |

## Messages and state

| Binding | Resource | Declared settings |
| --- | --- | --- |
| `JOB_QUEUE` | `studioos-job-queue` | Batch 25 or 10 s, 3 retries, 30 s delay, then `studioos-job-queue-dlq` |
| `AGENT_QUEUE` | `studioos-agent-queue` | Batch 5 or 5 s, 3 retries, 30 s delay, 10 consumers, then `studioos-agent-queue-dlq` |
| `AGENT_TASK` | Workflow `studioos-agent-task` | Keeps 7 days after success, 30 after an error |
| `WORK_GRAPH_LEASE` | Durable Object | Fenced leases. Its flag `WORK_GRAPH_LEASES` is `off` |
| `AGENT_SCOPE`, `AGENT_SCOPE_SDK`, `AI_GOVERNOR` | Durable Objects | Agent runs and AI budget |
| `PIPELINE_ROOM`, `ONBOARDING_CHAT`, `DECK_PRESENCE`, `DECK_GEN_ROOM`, `DECK_REMOTE` | Durable Objects | Live updates for users |
| `MEETING_BOT_CONTAINER`, `MEETING_BOT_RUN` | Durable Objects, one in another Worker | Meeting bot |
| `WORKSPACE_ADMISSION` | Durable Object | Declared at top level and in production and preview |

`AGENT_ENGINE` is `off` and `AGENT_AUTONOMY` is `manual`. Queue message retention is not declared, so the
platform default would apply. Cloudflare documents [up to 14 days on paid plans and a fixed 24 hours on the free plan](https://developers.cloudflare.com/queues/platform/limits/),
and [four days for a dead-letter queue without an active consumer](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/).

## Environment and ownership boundary

The top-level and production binding names match. Preview uses environment-specific job and agent queues and dead-letter queues.
The same batch and retry settings are declared for the main queues. Preview omits `ASSETS`, `BACKUPS`, `CF_VERSION_METADATA`,
`DECK_QUOTES`, `IMAGES`, `MEETING_BOT_CONTAINER`, `STREAM` and `VECTORIZE`. Preview declares four cron triggers and production
declares seven. Both declare `AGENT_ENGINE=off`, `AGENT_AUTONOMY=manual` and `WORK_GRAPH_LEASES=off`. Binding name parity
cannot establish shared state, routing, access or residency. Model coordination has no approved binding in either environment.

The existing agent engine issue #3847 is closed and its implementation #4060 is merged. Release safety #10232 is merged.
Isolated lifecycle and capacity #4594 and release package inventory #10277 are open. Those records do not establish deployment,
tenant controls or production recovery for a new engineering consumer. [Agent runtime](https://github.com/AxalNetwork/StudioOS/pull/4060) · [Release safety](https://github.com/AxalNetwork/StudioOS/pull/10232) · [Preview qualification](https://github.com/AxalNetwork/StudioOS/issues/4594) · [Package inventory](https://github.com/AxalNetwork/StudioOS/issues/10277)

## Other bindings

`AI` (Workers AI), `ANALYTICS`, `BROWSER`, `IMAGES`, `STREAM`, `ASSETS`, `CF_VERSION_METADATA`, seven cron
triggers, logs and traces at full sampling, and the tail consumer `studioos-tail`. No workflow deploys
the tail Worker, so its live version can differ from the code.

## Patterns worth copying, and gaps

- **Copied:** the job consumer treats one key with two digests as a conflict and does not run it.
  An unreadable stop flag counts as set.
- **Avoided:** job idempotency rows have no retention rule, and a budget check in KV reads and then
  writes in two steps. These are observations for the StudioOS owner, not work for this repository.

## Disabled candidates

`cloudflare-archive-observer`, `engineering-notifications`, `engineering-slack`, `agent-compute` and
`workspace-engine` are in the repository. Their documents describe them as disabled, unprovisioned or
waiting for the owner. This project does not depend on any of them.
