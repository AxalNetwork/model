# Security

**Status:** proposed, not independently reviewed. Issues #32 and #65. The [operator guide](operator-guide.md) has the
steps for a host.

## What a call passes

1. The operation exists, and the input matches its closed schema.
2. The alias and every resource name are in the project's profile.
3. A cursor, if given, was made for this same call.
4. No pause of the provider is running.
5. The policy engine allows this principal, grant, operation and target, and writes a receipt.
6. The credential has a lease, belongs to the project, environment and account of the target, covers the zone and
   jurisdiction, has the permission and cannot write.
7. Each page and attempt has its own request budget admission and shared rate reservation. The connector checks the grant
   and credential again after the vault returns and after acquiring the rate reservation. It checks them once more
   before accepting the response.
8. The answer has the recorded form and the right account. Resources outside the scope are removed.
9. No credential is in the data. Text that reads like an order is flagged.
10. The audit entry is written. If that fails, nothing is returned.

Steps 1 to 6 happen before the read is sent. If a lease is due, step 6 sends one check of the token first, under a
budget of its own.

## Profile

The host keeps one private profile for each project. It never goes to Git or to a model.

```json
{
  "schemaVersion": "1.0.0", "kind": "CloudflareProjectProfile", "project": "project-a", "revision": 1,
  "targets": [{
    "alias": "main", "accountId": "<32 hex characters>", "environment": "production", "credentialRef": "project-a-read",
    "resources": { "zone": [{ "name": "shared.example", "id": "<zone id>" }], "worker": [{ "name": "api", "id": "<worker tag>" }], "kv": "*" }
  }]
}
```

- A kind that is not listed is not available.
- `"*"` means every resource of that kind in the account. Use it only where one project owns the account.
- Zones are always listed, because a zone path does not contain the account.
- `r2Jurisdictions` names the R2 jurisdictions that may be asked, `default` if it is missing. An R2 entry can
  carry its `jurisdiction`. The same name in two jurisdictions is two buckets.
- `accountWide: true` says that this project owns the whole account. Some host-only reads need it.
- For R2, Vectorize, AI Gateway and Workflows, `id` is the name again.
- A credential serves one account and one environment. Targets that differ in either need another one.
- Run `assertSeparated` over all profiles. It refuses two projects that claim one resource or one credential.

## Authority

| | Capability | Resource in the grant | Approval |
| --- | --- | --- | --- |
| Reads | `cloudflare.read` | `cloudflare/<project>/<operation>:<alias>` | standing grant |
| Host-only reads | `cloudflare.posture.read` | `cloudflare/<project>/<operation>:<alias>` | standing grant, for a principal of type `tool` only |
| D1 schema | `cloudflare.schema.read` | one artifact id for each exact read | grant and a signed decision |

For a D1 schema, `describeRead` gives the approver the full description and its digest. The id covers the
account, the database and the table. Another table needs another approval. The grant must be for one use
(`maxUses: 1`): the engine counts it over all processes, so an approval works once. A read that fails after the
engine allowed it has used it up.

`policy-2026.12.1` holds the first and the last. `policy-2026.12.2` adds `cloudflare.posture.read`. Both need
an independent review before anybody grants one of them. A grant for an older version stops working.

## Credentials

`CredentialHost` lends a token only while it has a lease. A lease lasts 15 minutes at most and needs all of these:

1. **A manifest that the owner signed.** It names project, environment, account, zones, jurisdictions,
   permission groups, token id and end date. A write permission is refused.
2. **A verification by Cloudflare.** The token is active, inside its time, and has the id of the manifest.
   Cloudflare does not say there what the token may do, and the connector does not guess.
3. **Evidence of the permissions, if the host has a source for it.** A separate management credential reads the
   policy of the token, and it must equal the manifest. Without it, the permissions rest on the owner's word
   alone. `status()` shows this as `owner-attested`.

What a read may touch is what profile, grant and credential all allow.

- **Vault:** the secret stays in the vault and is read for each request. `commandVault` reads the macOS
  Keychain (pass `HOME`) or the Linux Secret Service (pass `DBUS_SESSION_BUS_ADDRESS`). It has run only against
  a stand-in for those tools. For another vault, implement `read` and run `vaultProblems` of the test kit against it.
- **Rotate:** store the new token under a new name and install a manifest with a higher revision. The old token
  serves until the new one is verified. Then an older manifest is refused.
- **Revoke:** `revoke` stops every process that shares the state file, before its next request. An answer that
  is still on its way is dropped. Delete the token at Cloudflare as well.
  `revokeToken` does the same with only the id of the token.
- **A check fails:** the next one waits 1 second, then 2, 4 and so on up to 60. Callers who try again send nothing. A
  lease that still holds is used until its end, but not after Cloudflare refused the token.
- **Lease audit:** when an audit sink is configured, installation and renewal must be recorded before the lease becomes
  usable. A record failure leaves any previous lease subject to its original expiry.
- **Verification and policy reads:** the host checks cancellation, manifest expiry, token revocation and manifest revision
  before each outbound verification or permission request, including after any wait for a rate reservation.
- **A check hangs:** it ends after 15 seconds (`checkTimeoutMs`), also when only the vault hangs.
- **A quiet session:** its lease ends. The next list or call checks the credential once more, if the grant still allows
  a read with it. In your own code, call `connector.refresh()` before `functionTools`.
- **Management:** a token that can read or change other tokens is never accepted for clients.
- The value appears in no input, answer, error, log, audit entry or process argument.

Create one account token for each project and account, with read groups only.

## Rate

One **rate policy** says how many requests may go out for a group of tokens, and nothing else does. The owner approves it.

| Field | Meaning | Allowed |
| --- | --- | --- |
| `rateGroup` | the tokens that share a limit at Cloudflare. Every manifest for these accounts names the same group | a short name |
| `revision` | grows with each change | from 1 |
| `windowMs` | how long a request counts | 5 to 60 minutes, never less than at Cloudflare |
| `requestsPerWindow` | reads, GraphQL queries, checks and policy reads together | up to 1,200 |
| `graphqlPerWindow` | GraphQL queries among them. Cloudflare limits them separately | up to 300 |
| `requestsPerOperation` | one operation in one account and environment | up to `requestsPerWindow` |
| `scopes` | the accounts and environments | each one in one policy only |

`RATE_DEFAULTS` is half of what Cloudflare [allows](https://developers.cloudflare.com/fundamentals/api/reference/limits/).
Cloudflare also counts the dashboard and other clients, which the connector cannot see.

**The file decides.** `SharedState` keeps the policy and the count in one SQLite file for all processes of a host. The
first process writes the policy. A later one with other values does not start, whether they are higher or lower, and
sends nothing. No method takes a limit from its caller. The connector and `CredentialHost` must use the same state, or
the connector does not start. `MemoryRate` has the same rules for one process.

**A request** takes its place in one transaction, after the budget said yes and directly before it is sent. A task without budget, a
vault that fails or a full window therefore uses up nothing. A read also takes its place in the budget before its credential is
checked, because that check is a request too: a task that has used up its budget cannot make a host check a credential again and
again. Listing the tools can still renew a check. A 429 or an empty allowance stops the whole group. `Ratelimit` can name several limits, and one
that is empty is enough. After a 5xx the group goes on, and a further attempt waits for as long as `Retry-After` says, or
does not happen when that is longer than the host's `maxWaitMs`.

**A change** needs an operator, the policy in force, a higher revision, and a window in which nothing was sent. See the
[operator guide](operator-guide.md#change-the-rate-policy). A process that still runs with the old policy sends nothing more.

Each process checks the state file's version, structure and policy on startup. Before reserving a request, it checks the
current policy revision, canonical body, digest and scope binding, the timestamps and the file identity. The audit entry
for a refusal reports the code in `rateRefusal` and identifies the policy by digest. No error names an account. If authority
ends while acquiring the rate reservation, the unsent request returns its quota place. The rate window retains the
reservation until it expires.

**Limits of this design:** it holds for one host. Several hosts need policies that together stay below the total. Whoever
can write the file can delete rows from it, and no check would see that. So the file is readable for its owner only.

## Request budget

`RequestQuota` holds a hard limit for one grant in one project, account and environment. Each request takes its place
in one transaction, before it is sent. No connector, host reader or credential host starts without a budget, and a
budget that fails lets nothing through.

- A request that may have left the host stays counted: after a lost answer, a crash, or a result that could not be
  stored. Only a request that certainly was not sent gives its place back.
- One place is one request, also when a credential provider calls back twice.
- `ledgerBudget` also reserves money for each request, in the ledger of #12. It refuses an unknown price. Without it,
  every report says that the cost is `unknown`.
- The policy engine gets no cost for a Cloudflare read, because the number of requests is not known there. If a policy
  asks for one, the engine refuses the read.
- A caller sees `BUDGET_EXHAUSTED` and no number. The reason is in the audit entry.

**Tested with whole servers.** `shared-limits.test.ts` starts several MCP servers as processes with one set of state files.
They read pages, repeat failed reads, check the credential, are killed and start again. The mock provider counts what
arrives: never more than the limit, and one place less for each request that a killed server had begun. Servers with another
policy send nothing, also when six start at one moment with two policies.

**Limits of this design:** the quota is one file on one host. Hosts that share an account need separate limits that
together stay below the total. Whoever can write the file can change it. A management source for `evidence` is counted
as one request for each call, and must not send more.

## What a caller can learn

- A name outside the profile gives `NOT_AVAILABLE`, whether it exists or not.
- For named resources, the connector searches the pages itself and returns only matches. It gives no count
  and no cursor.
- A binding or route to another project's resource shows `[outside this project]`. So its existence is
  visible, but not its name.
- How long a search takes can hint at the size of the account. This is accepted.

## Refusals and recovery

| Code | Do |
| --- | --- |
| `NOT_AVAILABLE` | Check the profile and the grant. The audit entry shows how far the call came |
| `AUTHORITY_ENDED` | Issue a new grant. The old one is not extended |
| `APPROVAL_REQUIRED` | Have a person sign this exact read |
| `CREDENTIAL_SCOPE` | Create a token with only the permission in the operation reference |
| `RESPONSE_SCOPE`, `RESPONSE_UNSAFE` | Stop. Treat it as an [incident](docs.md#incidents) |
| `CREDENTIAL_UNAVAILABLE` | Look at `status()`: the lease is missing, expired, revoked, superseded or rejected |
| `RATE_LIMITED` | Wait for `retryAfterMs`. The limit is shared with the dashboard and every other client |
| `BUDGET_EXHAUSTED` | Stop, or ask the owner for a new grant and limit. See [the request budget](operator-guide.md#the-request-budget) |
