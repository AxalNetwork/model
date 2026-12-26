# Security

**Status:** proposed, not independently reviewed. Issue #32.

## What a call passes

1. The operation exists, and the input matches its closed schema.
2. The alias and every resource name are in the project's profile.
3. A cursor, if given, was made for this same call.
4. No pause of the provider is running.
5. The policy engine allows this principal, grant, operation and target, and writes a receipt.
6. The credential belongs to the target's account, is valid, has the permission and cannot write.
7. One request goes out. After it, the engine checks again that the authority still holds.
8. The answer has the recorded form and the right account. Resources outside the scope are removed.
9. No credential is in the data. Text that reads like an order is flagged.
10. The audit entry is written. If that fails, nothing is returned.

Steps 1 to 6 happen before anything is sent.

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
- For R2, Vectorize, AI Gateway and Workflows, `id` is the name again.
- Run `assertSeparated` over all profiles. It refuses two projects that claim one resource.

## Authority

| | Capability | Resource in the grant | Approval |
| --- | --- | --- | --- |
| Reads | `cloudflare.read` | `cloudflare/<project>/<operation>:<alias>` | standing grant |
| D1 schema | `cloudflare.schema.read` | one artifact id for each exact read | grant and a signed decision |

For a D1 schema, `describeRead` gives the approver the full description and its digest. The id covers the
account, the database and the table. Another table needs another approval.

Both capabilities were added within policy version `policy-2026.12.1`. A reviewer must decide whether they
need a version of their own.

## Credentials

- `describe` tells the connector the account, permission groups and expiry. The host must get these from
  Cloudflare, for example with the token verification endpoint. The connector believes them.
- `withCredential` lends the value for one request. It appears in no input, answer, error or audit entry.
- Create one account token for each project and account, with read groups only. A token with any write
  group is refused.
- The connector cannot see a token that is broader than its description. It still reads only what the
  profile names.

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
| `RATE_LIMITED` | Wait for `retryAfterMs`. The limit is shared with the dashboard and every other client |

The rate state is kept in one process. Several processes with one token can exceed Cloudflare's limit
together.
