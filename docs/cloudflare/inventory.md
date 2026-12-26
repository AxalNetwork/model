# What StudioOS declares

Read from `wrangler.toml` and the named folders at `cac104bc9730cf2c80942a48e9d924b1fb06a669`. The issue
was written against `3623f3b15ad60125d276023c5792a72af5f82527`; 11 files differ, and none of them is cited in #15.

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
| `WORKSPACE_ADMISSION` | Durable Object | Preview only |

`AGENT_ENGINE` is `off` and `AGENT_AUTONOMY` is `manual`. Queue message retention is not declared, so the
platform default would apply. Cloudflare documents a [maximum of 14 days](https://developers.cloudflare.com/queues/platform/limits/),
and 4 days for a dead-letter queue without a consumer.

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
