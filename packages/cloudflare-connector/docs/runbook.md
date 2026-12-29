# Runbook for live reads

For the operator who does the first reads. Issues #38, #39 and #63. **Stop here if you have no signed approval:** only
the rehearsal is allowed without one.

| Page | Answers |
| --- | --- |
| [Approval packet](approval-packet.md) | what the owner has to decide, and which batches there are |
| [Programme](programme.md) | request, permission, expected answer and limit of each operation |
| [Operator guide](operator-guide.md) | how to set up a host |
| [Live results](docs.md#live-results) | the signed records |

## Rehearse first, without an account

```bash
node --disable-warning=ExperimentalWarning packages/cloudflare-connector/tools/rehearse.ts
```

It takes a few seconds. For all 56 operations it tries refused calls, reads, ends the authority, makes the evidence, replays
it and signs synthetic records. You should see one line for each operation, each with `0` requests for refused calls, and
at the end `SYNTHETIC. 56 of 56`. Name operations to run only those. **It qualifies nothing.**

`NO SECOND PAGE` means that the mock has too few entries to show paging there. On a real account the same words mean
that paging stays unproven. Add entries to the test account or say so in the record.

## Before the day

- [ ] The approval is in the ledger, and its digest of the plan is the one in [Programme](programme.md).
- [ ] `docs.ts --check` and `openapi.ts --check` pass at the commit that the receipts will name.
- [ ] The host is set up with one token for one batch, a limit from the table, the approved rate policy, and no retry.
- [ ] `credentials.status()` shows an active token with an end date, and `lastFailure` is `null`.
- [ ] `preflight` shows only the operations of the batch as ready.
- [ ] Private storage for the evidence exists. It is not this repository.
- [ ] A random key of 32 bytes for the stand-ins exists. Destroy it after the validation.
- [ ] The second person has time on the same day.

## One operation

1. Note the time. Look at the requests in `quota.report()`.
2. Try another target, a name outside the profile and a zone outside it. All are refused, and the number stays the same.
3. Read with `observe` of `tools/replay.ts`: it takes the steps of the programme and the transport of the host, and it
   returns the evidence without names, ids, text or times. If it ends with `REDACTION_LEAK` or `REDACTION_CHANGED`, keep
   nothing and open an issue.
4. Revoke the grant. The next call gives `AUTHORITY_ENDED` and sends nothing.
5. Compare the number of requests with the audit log of the account. It shows reads only.
6. Store the evidence. Sign a receipt with `evidenceDigest: bundleDigest(bundle)`, also after a failure.
7. For a client such as Claude Code, start the server with the recording transport and let the client make the same call. Each
   client has a receipt of its own.

For host-only operations, use trusted code with `createHostReader`. Then ask for the same thing through each client.
Nothing may be found, and the receipt says `denied` with 0 requests.

## The second person

1. Get the evidence from the private storage, and not from the operator's message.
2. Run `verify(bundle, receipt, 'live')`. It checks the digest, the definition and the number of requests, and it runs the
   connector on the evidence again.
3. Work through the points for the operation in the [checklist](checklist.md).
4. Look at the audit log of the account yourself. **The replay cannot show that the answers came from Cloudflare.**
5. Sign `accepted` or `rejected`.

## After the batch

1. Delete the token at Cloudflare. Then run `revokeToken`.
2. Add the records to the ledger, set `asOf`, run `docs.ts` and open a pull request.
3. Correct permissions, limits and totals in the operations where the read showed something else. That changes the
   digest, so the operation has to be read again.

## Troubleshooting

| You see | Look at | Do |
| --- | --- | --- |
| `NOT_AVAILABLE` | `preflight` | It names the missing grant, permission or resource. Nothing was sent |
| `CREDENTIAL_UNAVAILABLE` | `lastFailure` in `credentials.status()` | Do what the [table of reasons](operator-guide.md#credentials-that-fail-or-end) says. After a failed check, wait until `nextCheckAt` |
| `PROVIDER_AUTH` | the permission in the programme | Record a failure. Do not add a permission without the owner |
| `NOT_ENTITLED` | the plan of the test account | Record a failure. The plan is a decision of the owner |
| `RATE_LIMITED` | `retryAfterMs` | Wait. Other clients of the account count too. The repetition has to fit into the limit |
| `BUDGET_EXHAUSTED` | `quota.report()` | Stop. More requests need a new approval |
| `RESPONSE_DRIFT` | `openapi.ts --check` | Cloudflare answers differently from its document. Record a failure and open an issue |
| `RESPONSE_SCOPE`, `RESPONSE_UNSAFE` | the profile | Stop the batch. It is an [incident](docs.md#incidents) |
| `TIMEOUT`, `TRANSPORT_FAILED` | the audit log of the account | The request counts. Repeat once if the limit allows it |
| `REPLAY_DIFFERS` | the commit of both people | Use the same commit. If they are equal, reject |
| `OPERATION_OUTDATED` | the version in the evidence | The connector has changed. Read again |
| `MODE_WRONG` | who made the evidence | It comes from the mock. It can never count |
| The generator stops with codes | the codes after `QUALIFICATION_INVALID` | One record is wrong. Correct it before it is merged, and never remove a merged one |
| A client does not show a tool | [MCP](mcp.md) | Page size, pins and the grant each hide tools. A client that reads one page needs a task profile |
| A client gets no more answers | [Slow clients](mcp.md#slow-clients) | It stopped reading. Start both again. Requests that went out count |

## What is not ready

- No account, approval, key or operator exists. Every item in [Before the day](#before-the-day) is open.
- Two operators have not done the [rehearsal](two-operators.md) yet.
- No session of Claude Code, Codex or a local model has been recorded with the recording transport.
