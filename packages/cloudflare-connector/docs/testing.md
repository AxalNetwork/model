# Testing

**Status:** proposed. Issue #38.

```bash
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test "packages/**/*.test.ts"
```

```bash
node packages/cloudflare-connector/testing/mutate.ts
```

The first runs the tests, without a network. The second breaks one guard at a time in a temporary copy and
expects a test to fail. It takes several minutes. Name single guards to test only those.

## What is proven, and where

| Claim | Evidence |
| --- | --- |
| Every operation has a success, a denial and a failure case | `connector.test.ts`, over the whole registry |
| Refused calls send nothing and use no credential | the mock counts requests and credential uses |
| Two projects with the same names stay apart | both test credentials open both accounts, so only the connector separates them |
| 100 generated scopes return every authorized resource once and nothing else | `inventory.test.ts`, against the fixtures and not the connector |
| Paths, permissions and types match Cloudflare | `parts.test.ts`, against the recorded OpenAPI extract |
| A client that is slow, stalls, leaves or sends thousands of messages stays inside the limits | `stdio.test.ts` |
| What each way to offer tools costs a small model | `small-model.test.ts` |
| Tasks, short schemas and time limits: nothing is offered beyond the grant, every result fits, and a late call sends nothing | `context.test.ts` |
| Code, MCP and local models get equal answers | `mcp.test.ts`, for every operation |
| A credential works only with manifest, verification and lease, and ends at once | `credentials.test.ts`, with fake tokens |
| Eight processes share one limit exactly | `credentials.test.ts`, with real processes and one file |
| Fixed bodies, jurisdictions, host-only records and retries | `reads.test.ts` |
| No request without a place in the budget; exact limits for eight processes; killed processes and lost answers stay counted; money is separate | `budget.test.ts` |
| All 56 operations against 21 kinds of bad answer, timeouts, retries and names of another account | `contract-matrix.test.ts` |
| A client cannot find, name, call or relabel any of the 15 host-only operations | `boundary.test.ts` |
| An exact approval works once, for one read | `boundary.test.ts` |
| Tool names, schemas and versions fit the documented limits of Claude Code, Codex and local runtimes; pins | `compatibility.test.ts` |
| The package works in a clean consumer, offline | `package.test.ts` |
| A second project with its own identity, accounts and rules can use it; recorded messages of three clients work; pins stop a changed upgrade | `second-project.test.ts` |
| Several servers with one set of state files stay inside one limit, also when some are killed and start again, start at one moment, or have another policy | `shared-limits.test.ts` |
| One rate policy for all processes: conflicts, changes, damaged, replaced and locked files, and files of version 3 | `rate-policy.test.ts` |
| Slow, broken or refused checks of a credential stay inside the limits and never show a secret; an idle session gets its tools back | `host-state.test.ts` |
| The programme for live reads works against the mock for all 56 operations; evidence has no real value; changed evidence is found | `programme.test.ts` |
| The state of the live reads does not depend on the order of the records | `qualification.test.ts` |
| Metrics of a bucket in another jurisdiction | `jurisdiction.test.ts` |
| Nothing is written | the mock records any other method or SQL |

The mock was written from the API documents and not from the registry. It proves that the connector follows
those documents. It does not prove that Cloudflare does.

## Performance baseline

Demonstration server with mock data on a shared 4-core Linux container, Node 22.24. Two runs of 7 starts
with 5 calls each; the ranges are the two medians. Network time to Cloudflare is not included.

| Step | Median | Slowest |
| --- | --- | --- |
| Start of the process to the first answer | 390 to 441 ms | 550 ms |
| `tools/list` with all tools | 24 to 30 ms | not recorded |
| One read, with policy decision and audit entry | 24 to 32 ms | 72 ms |

## Not proven

- **Any behaviour of the live API.** All products are unverified. See the [checklist](checklist.md).
- **Real vaults.** Keychain and Secret Service were replaced by a stand-in.
- **The permissions of a real token.** No management credential exists, so evidence was synthetic.
- **Answers of a model.** The gates of 98% correct tool and target and 95% correct configuration answers need
  real clients and a labelled set.
- **Independent review and the rehearsal with two operators.**

## Live qualification

The steps are in the [operator guide](operator-guide.md#qualify-an-operation), and what is missing for each operation is
in the [matrix](qualification-matrix.md). [Live results](docs.md#live-results) says what counts. Nothing starts before the owner approves the run and the credential.

## Recovery

A failing contract test after a new extract means that Cloudflare changed something. Follow
[API changes](docs.md#api-changes). Do not edit the extract by hand.

## Offline verification matrix

```sh
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts packages/cloudflare-connector/tools/rehearse.ts --matrix
```

The matrix lists the operation and tool digests, client or host surface, authorized observations, refusals, provider
failures and request counts. Each planned observation runs against the two-account mock and is replayed. A separate
mock 503 must refuse without returning data. Revocation or exhaustion of exact approval must send zero additional
requests. A missing, repeated or mismatched observation leaves the row `incomplete`. An incomplete matrix exits with
failure. The output has its own digest and marks every live result `unverified`.

Live qualification remains blocked until an owner approves an isolated account, read credentials with verified scope
and expiry, an operator and a request budget. A separate validator must review each observation. The reviewed ledger
pin and the test-account prerequisites are tracked under [#63](https://github.com/AxalNetwork/model/issues/63).
