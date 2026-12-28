# Operator guide

**Version 3.1.0.** For the person who runs the connector on a host. Proposed, not independently reviewed, and
never used with a real account.

The connector reads. It cannot create, change or delete anything at Cloudflare, and you do not need a token
that can.

## What you need

| From | What |
| --- | --- |
| The owner of the account | An account token with read groups only, one account and an end date. A signed manifest. For each task: a grant and a limit of requests |
| You | A vault, two state files outside the repository, a cursor key of 32 random bytes |
| The owner of the money, if the reads cost something | A budget in the ledger and a price list with a rate for `cloud_units` |

## Set up a host

1. Store the token in the vault under a new name. Put it nowhere else.
2. Have the owner sign the manifest: project, environment, account, zones, permission groups, token id, end date.
   One credential serves one project and one environment.
3. Write the profile. Name each resource. Use `"*"` only where one project owns the account.
4. Open the parts as in [host.ts](../examples/host.ts). `openProject` checks that no two projects overlap.
5. Set the limits: `maxRequests` for the grant, and `maxChecks` for the credential. A host that runs all day checks
   a credential about eight times an hour. The count is final for the grant, so plan for its whole life.
6. Run `preflight`. It sends nothing and lists what is missing for each operation:

```ts
import { preflight } from '../packages/cloudflare-connector/host-only.ts';

for (const row of preflight(options, quota)) if (!row.ready) console.log(row.operation, row.target, row.missing);
```

Show its output to operators only. A client must not learn what it may not do.

## The request budget

Every request takes a place before it is sent: each page, each new attempt and each check of a credential.

| Result | Counts | When |
| --- | --- | --- |
| `answered` | yes | Cloudflare sent anything back, also an error |
| `open` | yes | sent, and no result yet, or the process has ended |
| `unknown` | yes | lost connection, timeout, or cancelled after the start |
| `not_sent` | no | certainly nothing left the host, for example because the vault failed |

- `quota.report()` shows all of them for each project, account, environment and grant.
- The limit of a scope cannot be raised. More requests need a new grant and a limit for it.
- **Do not delete the quota file.** Every limit would start again. With the ledger, a repeated request number is
  refused with `ADMISSION_REUSED`; without it, nothing notices.

**Requests are not money.** The quota alone says `money: unknown`, in its reports and in each audit entry. That
means nobody limits the cost. It does not mean the reads are free. To limit money, use `ledgerBudget`: it refuses
a request without a valid price. A price of zero counts only when the owner's price list states it.

With `ledgerBudget`, plan two limits of the task as well, or its reads stop with `BUDGET_EXCEEDED`:

- **Calls:** each page and each new attempt uses one of the task's `maxCalls`.
- **Time:** each running request holds `wallMs` (20 seconds by default) of the task's time. After an answer, only the
  time it took is charged. After a lost answer, all of it stays held until a person reconciles it.

## After a crash

1. Start no host yet. Open the same quota file and ledger.
2. Run `recover()` of `ledgerBudget`, or `quota.reconcile()` without a ledger. Requests without a result become
   `unknown`. They keep their place and their money.
3. Compare them with the audit log of the Cloudflare account.
4. A person, and never an agent, settles the money with `ledger.reconcile` and the evidence. The places stay
   taken.
5. Start the host. Do not repeat reads by hand: the caller asks again if it still needs them.

## Everyday work

| Task | Do |
| --- | --- |
| Rotate a token | Store the new one under a new name. Install a manifest with a higher revision. Then delete the old token at Cloudflare |
| Stop a grant | Revoke it in the policy engine. Reads that are running stop before their next request |
| Stop a token | `revoke(ref)`, or `revokeToken(id)` on a host without its manifest. Then delete it at Cloudflare |
| Approve a D1 schema read | `describeRead` gives the text and digest to sign. Issue a grant with `maxUses: 1`. Another grant is refused |
| Give a client fewer tools | Grant fewer operations, or pass `pins` to the MCP server. See [MCP](mcp.md#pinned-tools) |
| Upgrade | See [below](#upgrade-from-20) |

## When something is refused

| Code or audit field | Do |
| --- | --- |
| `BUDGET_EXHAUSTED` | Look at `budgetRefusal` in the audit entry |
| `QUOTA_MISSING` | Open a limit for this grant, account and environment |
| `QUOTA_EXHAUSTED`, `QUOTA_CLOSED` | Decide whether the task needs a new grant |
| `BUDGET_EXCEEDED`, `DEADLINE_PASSED` | The ledger has no money or time left for the task |
| `RATE_MISSING`, `RATE_EXPIRED` | The price list lacks `cloud_units` or is out of date. Do not enter zero to get past it |
| `BUDGET_UNAVAILABLE` | The quota file or the ledger failed. Nothing was sent. Repair it first |
| `requestsUnsettled` above zero | The result could not be stored. The request stays counted |
| `CREDENTIAL_UNAVAILABLE` | `status()` shows the lease. The limit for checks may be used up |

The other codes are in [Security](security.md#refusals-and-recovery).

## Qualify an operation

**Do not start without the written approval of the owner for a named test account.** Until then, only the
[rehearsal](runbook.md#rehearse-first-without-an-account) is allowed. It needs no account.

- What the owner decides, and in which batches: [Approval packet](approval-packet.md)
- Request, permission and limit of each operation: [Programme](programme.md)
- The steps for the operator and for the second person: [Runbook](runbook.md)

Keep no answer, account id or token in Git.

## Upgrade from 3.0

Install the package. Profiles, manifests, grants, tool pins and both state files stay valid. What is different:

- A failed check of a credential is not repeated at once: the wait grows from 1 to 60 seconds.
- Checks and reads of a credential's policy count in the shared rate.
- After a quiet time, a list or a call of a client may cause one check of the credential. `maxChecks` has to have room.
- Bucket names with `_` are refused. R2 has none.
- A task whose budget is used up takes no place in the shared rate any more.
- The MCP server lets calls wait when the client reads slowly or sends many at once. Before, it refused everything over 8
  requests. See [Slow clients](mcp.md#slow-clients).
- `serveStdio` returns a report. If `undelivered` is above zero, end the process, as in the examples.
- A live result of 3.0 would not count for 3.1. There is none.

To go back, install 3.0.0. It opens the same files.

## Upgrade from 2.0

1. Stop the host.
2. Have the owner sign new manifests. The form is `2.0.0` now, with `project` and `environment`. Older ones are
   refused.
3. Give each project and each environment a credential of its own.
4. Pass a `budget` to the connector, the host reader and `CredentialHost`. None starts without one.
5. Import host-only reads from the entry `host-only`.
6. Issue grants for exact reads with `maxUses: 1`.
7. Keep the shared state file: its form has not changed.

To go back, stop the host and install the earlier package with the earlier manifests. Version 2.0 ignores the
quota file, so **it has no hard limit**.
