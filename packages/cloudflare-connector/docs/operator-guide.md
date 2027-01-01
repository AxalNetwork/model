# Operator guide

**Version 4.0.0.** For the person who runs the connector on a host. Proposed, not independently reviewed, and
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

Rehearse with the synthetic consumer first. Setup with a real vault and account requires separate owner authorization and
an independent operator review. See [the second-project example](../examples/second-project/host.mts).

1. Run the broker under a dedicated OS identity. Keep the vault and the two SQLite files outside the repository. Use a
   host-local directory writable only by that identity, including for SQLite sidecar files. All clients for the same
   host use the same rate and quota files. Never copy a database for a second broker to use as an independent counter.
2. Keep the value in the vault and give the broker only the ability to look up approved references. Use a fixed vault
   command with the minimum environment it needs. Keep values out of manifests, client environments, command arguments,
   Git and diagnostics. Route audit entries to a host-owned sink and verify it is writable.
3. Have the account owner sign the manifest for the intended account, project, environment, zones and read permissions.
   Configure the trusted public key on the broker. Keep the signing key with the owner. Successful token verification
   confirms identity and activity. The signed manifest supplies permission scope. A separately authorized policy reader,
   when configured, must also agree with the manifest.
4. Write the profile with the account alias and named resources. Use `"*"` only where one project owns the account.
   Load the same owner-approved policy into every process. Use its group for the credential checks, policy reads and
   tool requests. Give both the connector and `CredentialHost` the same `SharedState`. See [host.ts](../examples/host.ts).
5. Open `maxRequests` for each grant and `maxChecks` for each credential. Include pages, retries and verification
   calls in your planning. Use the ledger for requests with a monetary budget.
6. Run `preflight`. It sends nothing and lists what is missing for each operation:

```ts
import { preflight } from '../packages/cloudflare-connector/host-only.ts';

for (const row of preflight(options, quota)) if (!row.ready) console.log(row.operation, row.target, row.missing);
```

Show the output only to authorized operators. Confirm rate policy digests on restart. If a process cannot open the
approved files or disagrees with the policy, hold it and diagnose the failure. Keep the existing files in place.

## The request budget

Every request takes a place before it is sent: each page, each new attempt and each check of a credential.

| Result | Counts | When |
| --- | --- | --- |
| `answered` | yes | Cloudflare sent anything back, also an error |
| `open` | yes | admitted and awaiting settlement, including after a process exits |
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
| Rotate a token | Have the owner sign one manifest per credential reference and revision. Store the new token under a new vault reference. Install the higher revision, then have the owner retire the old token |
| Stop a grant | Revoke it in the policy engine. A read waiting for its vault value checks the grant again before dispatch |
| Stop a token | `revoke(ref)`, or `revokeToken(id)` on a host without its manifest. Then delete it at Cloudflare |
| Approve a D1 schema read | `describeRead` gives the text and digest to sign. Issue a grant with `maxUses: 1`. Another grant is refused |
| Give a client fewer tools | Grant fewer operations, or pass `pins` to the MCP server. See [MCP](mcp.md#pinned-tools) |
| Change how many requests may go out | See [below](#change-the-rate-policy) |
| Upgrade | See [below](#upgrade-from-31) |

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
| `RATE_POLICY_REQUIRED`, `RATE_POLICY_MISSING` | Give the host a policy for each account and environment, and remove old limits from its options |
| `RATE_POLICY_CONFLICT` | This process has another policy than the state file, or the manifest names another group. Use the approved file everywhere |
| `RATE_POLICY_OUTDATED`, `RATE_POLICY_CHANGED` | The policy was changed. Start this process again with the new one |
| `RATE_POLICY_ACTIVE`, `STATE_IN_USE` | Stop the processes, wait for the seconds in the message, and try again |
| `STATE_UNAVAILABLE` | Starter contention is retried for a bounded time. If startup still fails, check for active migrations, open transactions and directory permissions before trying again with the same files |
| `STATE_CORRUPT`, `STATE_REPLACED` | Stop the broker and see [A damaged state file](#a-damaged-state-file) |
| `CREDENTIAL_UNAVAILABLE` | `status()` shows the lease and why the last check failed. See [Credentials that fail or end](#credentials-that-fail-or-end) |

The other codes are in [Security](security.md#refusals-and-recovery).

## Credentials that fail or end

`status()` of `CredentialHost` is for the operator, and never for a client. It has no secret. Look at it each day:

| `attention` | Do |
| --- | --- |
| `TOKEN_ENDS_SOON` | Rotate the token. The warning comes 14 days before the end, or as early as `warnBeforeMs` says |
| `TOKEN_HAS_NO_END` | Make a new token with an end date, and rotate |
| `MANIFEST_ENDS_SOON` | Have the owner sign a manifest with a higher revision |
| `LAST_CHECK_FAILED` | Look at `lastFailure`. The next check can start at `nextCheckAt`, when a read asks for it |

If Cloudflare or the vault does not answer, a lease that still holds is used until its end. After a refusal it ends at once.
The audit has an entry for each installed, renewed, rejected and revoked credential and for each failed check, with the reason:

| `reason` | Means | Do |
| --- | --- | --- |
| `VAULT_FAILED` | The vault gave no answer or an error | Unlock or repair the vault. Look for the name in `secretRef` |
| `VAULT_VALUE_INVALID` | The value does not look like a token | Store it again, without a line end or a second line |
| `TOKEN_REFUSED` | Cloudflare does not know the token | It was deleted or rolled. Rotate |
| `TOKEN_NOT_THE_ONE` | It is valid, but has another id than the manifest | Compare the vault with the manifest. The wrong token was stored |
| `TOKEN_NOT_ACTIVE` | Somebody turned it off at Cloudflare | Ask why before you turn it on |
| `TOKEN_NOT_YET_VALID` | Its start is in the future | Wait, or compare the clock of the host |
| `TOKEN_EXPIRED` | Its end has passed | Rotate |
| `MANIFEST_EXPIRED` | The end that the owner signed has passed | Get a new manifest |
| `POLICY_DIFFERS` | The token has other permissions, zones or another account than the manifest, or the evidence is too old | Correct the one that is wrong. Do not sign what you find without asking the owner |
| `POLICY_UNREADABLE` | The separate credential could not read the policy | Repair that credential |
| `BUDGET_REFUSED` | The limit for checks, `maxChecks`, is used up | The owner opens a new one |
| `RATE_REFUSED` | No room in the rate policy, or Cloudflare asked for a pause | Wait |
| `RATE_STATE_FAILED` | The state file or its policy is not usable | See [A damaged state file](#a-damaged-state-file) |
| `PROVIDER_UNAVAILABLE` | No connection, status 429 or 5xx | Wait. Then look at the network and at Cloudflare's status |
| `ANSWER_UNREADABLE` | The answer has another form | Run `openapi.ts --check`, and open an issue |
| `TIME_LIMIT` | The vault and the check took over 15 seconds | Look at the vault first |
| `WITHDRAWN` | It was revoked or cancelled during the check | Nothing |
| `UNKNOWN` | None of these | Open an issue with the audit entry |

## Rehearse offline

Run these tests from the repository root with Node 22.24.0 or 24.24.0 and the locked dependencies already installed.

```bash
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test \
  packages/cloudflare-connector/security/{credentials,rate-policy}.test.ts \
  packages/cloudflare-connector/testing/{budget,shared-limits,second-project}.test.ts
```

The tests use disposable SQLite files and a synthetic vault. The shared-limit test reports the provider count,
requests per second, requests per logical call and the highest peak resident memory across measured workers.
The installed-package test checks that conflicting policies send zero requests and a restart keeps the rate window.

## Qualify an operation

**Do not start without the written approval of the owner for a named test account.** Until then, only the
[rehearsal](runbook.md#rehearse-first-without-an-account) is allowed. It needs no account.

- What the owner decides, and in which batches: [Approval packet](approval-packet.md)
- Request, permission and limit of each operation: [Programme](programme.md)
- The steps for the operator and for the second person: [Runbook](runbook.md)

Keep no answer, account id or token in Git.

## Change the rate policy

1. Let the owner approve the new policy. Its `revision` is higher than the one in force.
2. Stop the processes of this host, and wait one window. If a request was sent in it, the change is refused and the message
   says how long to wait.
3. Run this once:

   ```ts
   changeRatePolicy(statePath, systemClock, approvedNow, approvedNext);
   ```

4. Start the processes with the new policy. One that has the old policy does not start.

`report()` of `SharedState` shows the policy in force and what was sent in this window, without account ids. To move an account
to another group, first change the group that has it. A group without `scopes` has retired.

## A damaged state file

The file says which tokens were revoked. An empty one would accept them again.

1. Stop all processes, and keep the damaged file for the investigation.
2. Restore the last good copy. Do not delete rows by hand, and do not start with an empty file to get past the error.
3. Revoke every token again that was revoked after that copy was made: `revokeToken(id)`.
4. Wait through the full rate window and any provider pause before the first start. If you cannot establish when the latest dispatch or pause ended, keep the host stopped.

If the message says that a time is in the future, compare the clock of the host first.

## Rate and credential safety update for 4.0

This update keeps the existing rate and quota database formats. Startup retries a busy WAL transition for a bounded
time. A broker rechecks authority after the vault returns and before dispatch. A configured audit sink must record a
lease before the broker can use it. Keep the approved policy revision, the quota and the audit history when upgrading.

## Upgrade from 3.1

Operations, tools, answers, profiles, manifests, grants, tool pins and the quota file stay valid. The host needs a rate
policy, and the state file gets a new form.

1. Write a policy for each group that the manifests name, with every account and environment of its tokens. If the connector and
   `CredentialHost` had different limits, take the lower one. The fields are in [Security](security.md#rate).
2. Pass the policies to `SharedState` or `MemoryRate`, and that state as `rate` to the connector and to
   `CredentialHost`. Remove `requestsPerWindow` and `requestsPerOperation`. A host that still has them does not start.
3. Stop all connector processes and confirm the SQLite state is closed and checkpointed. Record the approved
   artifact digests, configuration, audit head and current authority. The connector uses an audit port with
   `record(entry)`. `CredentialHost` uses an audit callback. Route both to the same host-owned sink. Copy the closed v3.1 rate database for
   rollback. Keep the durable quota and audit files in place. Wait through the last applicable rate window
   and any longer provider pause.
4. Start one process. It takes over the file with all revocations and revisions. If something was sent in the last window, or
   Cloudflare asked for a pause, it stops with `STATE_IN_USE`, changes nothing and says how long to wait.
5. Before starting the others, check that quota usage, credential revisions, revocations and the audit prefix
   survived. From another process, verify that a conflicting policy is refused. Reconcile any unanswered
   admission as `unknown` before allowing more work. It stays counted.

**Old and new processes cannot share the file.** Version 3 does not know the policy. After the takeover, one that still
runs or starts again fails and sends nothing.

**To go back**, stop every process and retain the closed 4.0 state for investigation. Take the longest wait
across the old and new rate windows since the last dispatch and the latest provider pause. A 3.1 copy has
neither the 4.0 window nor its pause. If the latest dispatch or pause is unknown, keep the host stopped.

1. Verify the approved 3.1 tarballs, the closed 3.1 state copy and the current withdrawal and revision record.
   Preserve the live quota database and the audit log. Reconcile interrupted admissions and keep the charges
   that might have reached the provider.
2. Restore the 3.1 rate database after the quiet period. Before admitting work, replay every token and grant
   withdrawal and manifest revision advance since the copy. Missing, stale or changed authority evidence
   leaves the host stopped. The old binary cannot open the migrated v4 file.
3. Confirm that withdrawn tokens and grants still make zero requests, that quotas and audit history agree,
   and that every new request has fresh approved authority. If 3.1 cannot enforce the current policy or read
   the quota file, keep it stopped. Recover with verified v4 state and an owner-reviewed reconciliation.

### Installed 3.1 to 4.0 rehearsal

The audited predecessor is `d4a734066387e557919e7d06918dea1b01734478`, the first-parent predecessor of #228.
Use a clean detached checkout of that commit, prepare both checkouts with `npm ci --offline`, and from the
candidate checkout run:

```sh
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts \
  packages/cloudflare-connector/tools/rehearse-install.ts \
  --legacy <clean-3.1-checkout> --work <new-directory-outside-the-repository>
```

This builds actual 3.1.0 and 4.0.0 tarballs and installs them in separate synthetic consumers. Its receipt
compares busy-window refusal, policy mismatch, restart, retry, cancellation, an interrupted admission, a
later withdrawal, and the guarded rollback. The provider totals, quota outcomes and audit prefix are checked
before a separately authorized synthetic task resumes. The duration fields distinguish elapsed time from
injected rate-window time. Hold on any other binary pair until it has its own rehearsal.

## Upgrade from 3.0

First follow [Upgrade from 3.1](#upgrade-from-31). These things changed before it:

- A failed check of a credential is not repeated at once: the wait grows from 1 to 60 seconds.
- Checks and reads of a credential's policy count in the shared rate.
- After a quiet time, a list or a call of a client may cause one check of the credential. `maxChecks` has to have room.
- Bucket names with `_` are refused. R2 has none.
- A task whose budget is used up takes no place in the shared rate any more.
- The MCP server lets calls wait when the client reads slowly or sends many at once. Before, it refused everything over 8
  requests. See [Slow clients](mcp.md#slow-clients).
- `serveStdio` returns a report. If `undelivered` is above zero, end the process, as in the examples.
- A live result of an earlier version does not count for a later one. There is none.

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
