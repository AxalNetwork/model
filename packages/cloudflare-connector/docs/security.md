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
7. One request is taken from the request budget and one from the shared rate, and goes out. Each page and each new
   attempt does this again. Before and after it, authority and credential are checked again.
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
- **A check hangs:** it ends after 15 seconds (`checkTimeoutMs`), also when only the vault hangs.
- **A quiet session:** its lease ends. The next list or call checks the credential once more, if the grant still allows
  a read with it. In your own code, call `connector.refresh()` before `functionTools`.
- **Management:** a token that can read or change other tokens is never accepted for clients.
- The value appears in no input, answer, error, log, audit entry or process argument.

Create one account token for each project and account, with read groups only.

## Rate

`SharedState` counts in one SQLite file for all processes of a host. A request is taken from the limit of the
token's group and from the limit of the operation in that account, or from neither. If the file cannot be
used, nothing is sent. Cloudflare also counts the dashboard and other clients, which the file cannot see.
Without `SharedState`, each process counts for itself.

Checks of a credential and reads of its policy take a place in the same limit as reads. A 429 or an empty allowance
that a check gets also stops the reads of that group. A state file of a later version is refused.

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

**Two settings for one window.** `limits.requestsPerWindow` of the connector and `requestsPerWindow` of `CredentialHost`
count in the same rate, and each compares with its own number. Set both to the same value. Otherwise a check can go out
when the reads have already filled the window.

**Tested with whole servers.** `shared-limits.test.ts` starts several MCP servers as processes with one set of state files.
They read pages, repeat failed reads, check the credential, are killed and start again. The mock provider counts what
arrives: never more than the limit, and one place less for each request that a killed server had begun.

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
