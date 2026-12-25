# Testing

**Status:** proposed. Issue #38.

```bash
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test "packages/**/*.test.ts"
```

```bash
node packages/cloudflare-connector/testing/mutate.ts
```

The first runs the tests, without a network. The second breaks one guard at a time in a temporary copy and
expects a test to fail. It takes two to four minutes.

## What is proven, and where

| Claim | Evidence |
| --- | --- |
| Every operation has a success, a denial and a failure case | `connector.test.ts`, over the whole registry |
| Refused calls send nothing and use no credential | the mock counts requests and credential uses |
| Two projects with the same names stay apart | both test credentials open both accounts, so only the connector separates them |
| 100 generated scopes return every authorized resource once and nothing else | `inventory.test.ts`, against the fixtures and not the connector |
| Paths, permissions and types match Cloudflare | `parts.test.ts`, against the recorded OpenAPI extract |
| Code, MCP and local models get equal answers | `mcp.test.ts`, for every operation |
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

- **Any behaviour of the live API.** All products are unverified.
- **Answers of a model.** The gates of 98% correct tool and target and 95% correct configuration answers need
  real clients and a labelled set.
- **Independent review and the rehearsal with two operators.**

## Live qualification

Do this for one operation at a time, and only after the owner approves the run and the credential.

1. Use a test account without customer data, and an account token with one read group that expires in a day.
2. Describe one target with one named resource. Run one read through [host.ts](../examples/host.ts).
3. Keep the audit entry and compare the answer with the dashboard. Keep no answer, id or token in Git.
4. Withdraw the grant and show that the next read is refused. Then delete the token.
5. Record operation, date, reviewer and result in the issue. Until then, the operation stays unverified.

## Recovery

A failing contract test after a new extract means that Cloudflare changed something. Follow
[API changes](docs.md#api-changes). Do not edit the extract by hand.
