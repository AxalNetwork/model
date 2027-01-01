# Use the connector in your project

For somebody who adds the connector to another repository. Everything here works offline with invented accounts.
Issues #31, #37 and #68.

**Do not copy the connector.** Install the package, and keep only what belongs to your project in your repository.

| Yours | From the package |
| --- | --- |
| Project name, profile, principals, rules, state files, pins | operations, checks, credential host, limits, MCP server |

## Start

[`examples/second-project/`](../examples/second-project) is a whole project called `orbit-notes`. It has its own
rules and needs nothing from this repository.

1. Build and install the two packages as in [Package](packaging.md#build-and-install).
2. Copy `host.mts`, `server.mts` and `check.mts`, and compile them.
3. Run the check. It prints one line of JSON:

```bash
node check.mjs state-check
```

4. Compare: `deniedRequests` is 0, `accountShown` is `false`, `writes` is 0, and `after` is `AUTHORITY_ENDED`.
5. Replace the four parts marked `OFFLINE` in `host.mts`, but only after the approval in
   [Operator guide](operator-guide.md#qualify-an-operation).

## Identities

- **Project:** choose one name and use it in the profile, the manifests and the authorization. The connector does not
  start when they differ.
- **Principal:** the person who sets up the client writes it into the command of the server. No tool has a field
  for it, so a model cannot choose it.
- **Rules:** write an `AuthorizationPort`. `RuleBook` in the example is a small one. It must say no in doubt, answer
  `recheck` before every request, and throw when it cannot write its log.
- **Exact approvals:** `RuleBook` always refuses D1 schema reads. Give them only to a system in which a person signs
  one exact read that works once.
- `binding` must change with the principal and with the rules. Otherwise an old cursor or list stays valid.

## Accounts

| Rule | Why |
| --- | --- |
| Give each account and environment a target with a short alias, such as `live` | the client sees the alias and never the account id |
| Name every resource. Use `"*"` only if the project owns the whole account | a name that is not there is refused without a request |
| One credential for one project and one environment | the manifest is refused otherwise |
| Several projects on one host: give all profiles to `assertSeparated` | it finds resources that two projects both claim |
| The state file is shared by all processes that use one account | the limit of requests is for the account and not for the process |
| The quota file goes into the backup | without it, every limit starts again |

## Clients

| Client | How |
| --- | --- |
| Claude Code | [claude-code.mcp.json](../examples/claude-code.mcp.json) with `node server.mjs <state folder> <principal>` |
| Codex | [codex.config.toml](../examples/codex.config.toml) with the same command |
| Local model over MCP | [stdio_client.py](../examples/stdio_client.py), only Python |
| Local model in your process | `functionTools` and `runFunctionCall`, see `check.mts` |

Give a small model only the tools of its task: `functionTools(connector, { tools: ['cloudflare_workers_list'], maxBytes: 4096 })`.

### What was simulated, and what was measured

| | Simulated in the tests | Seen with the real client, 28 December 2026 |
| --- | --- | --- |
| Claude Code 2.1.358 | Its messages, replayed against the installed package, then two tool calls | `claude mcp list` connects to the installed server and lists the tools |
| Codex 0.180.0 | Its messages with three tools per page, then two tool calls | Its MCP status call reads all 7 tools of the installed server over three pages |
| Official TypeScript SDK | Its messages with `2025-11-25`, then two tool calls | All 7 tools of the installed server over three pages, and one call |
| `stdio_client.py` | | Lists the tools of the installed server and calls one |
| `functionTools` | One call, one tool that is not granted, one that is no JSON | No local model was run |

**No model has chosen a tool in any of these.** The recorded messages are in `testing/client-patterns.json`. The only
transport is stdio. There is no HTTP transport, so a remote client cannot connect.

## Contracts and versions

| What | Version | Changes when |
| --- | --- | --- |
| `@axalnetwork/cloudflare-connector` | `INTERFACE_VERSION` | any code of the connector changes |
| `@axalnetwork/engineering-contracts` | 1.0.0, pinned exactly by the connector | the shared contracts change |
| Tool pin | digest of name, description and schemas | a tool looks different to a model |
| Operation digest | digest of one operation | the request, the checks or the permission change. **Grants for the old one stop working** |
| Profile `1.0.0`, manifest `2.0.0` | `schemaVersion` | never by itself. Another form is refused |
| Shared state file and quota file | a number in the file | a file of a **later** form is refused, so an older package cannot misread it |

## Upgrade

1. Install the new package on a copy of the host. Compare both `content` digests with the ones you were given.
2. Start the server with your old `tool-pins.json`. It stops if a tool changed, and new tools stay hidden.
3. Read what changed in the pins. Then write new ones with `node check.mjs pins`, and commit them.
4. Issue new grants where an operation digest changed.
5. Run `check.mjs` with a new state folder.
6. Follow the version-specific stop and takeover steps. Preserve the active quota database and the audit
   history, and verify any restoration of rate state against the current withdrawals.

| Version | Upgrade |
| --- | --- |
| 3.x to 4.0 | needs a rate policy and a quiet window: [Operator guide](operator-guide.md#upgrade-from-31) |
| 2.0 to 3.x | needs work: [Operator guide](operator-guide.md#upgrade-from-20) |
| 3.0 to 3.1 | no work: [Operator guide](operator-guide.md#upgrade-from-30) |
| Patch and minor | nothing, except where the release notes name a changed digest |
| Major | read the upgrade section first |

The repeatable binary comparison builds the 3.1.0 predecessor of #228 and the 4.0.0 candidate from pinned
checkouts. The installed CI fixture separately tests the 3.1 database shape and busy-window refusal. CI can
run that fixture without a historical checkout. See the [rehearsal and rollback steps](operator-guide.md#installed-31-to-40-rehearsal).
Review other version pairs separately. If the old package refuses the quota, leave the host stopped and
retain the evidence for recovery with a supported version.

## When it does not work

| You see | Cause |
| --- | --- |
| `PROFILE_INVALID`, `BUDGET_REQUIRED` | the configuration is wrong, and the text says where. Nothing was sent |
| The client shows only `cloudflare_targets` | no rule allows an operation, or the credential could not be checked. Look at `credentials.status()` |
| Answers stop, or the server ends with status 1 | the client does not read. See [Slow clients](mcp.md#slow-clients) |
| The server ends with `TOOLS_CHANGED` | the package has other tools than your pins. See [Upgrade](#upgrade) |
| `STATE_UNAVAILABLE` | the file is not writable, or a later version wrote it |
| Every read gives `BUDGET_EXHAUSTED` | no limit is open for this binding. Changed rules give a new binding |
| The client sees fewer tools than you expect | it may read only the first page. Leave paging off and grant fewer operations |
