# Architecture

**Status:** proposed, not independently reviewed. Issue #31. Interface version 4.0.0.

One typed connector that any project can use to read its own Cloudflare configuration. It is read-only,
works offline against a mock, and has never been run against a real account.

```mermaid
flowchart LR
  subgraph clients [Clients]
    A[Application code]
    M[MCP over stdio]
    L[Local model]
  end
  A & M & L --> C[Connector]
  C --> R[Operation registry]
  C --> P[Project profile]
  C --> Z[Authorization port]
  H[Trusted host code] --> HR[Host reader]
  HR --> C
  C --> K[Credential host]
  K --> V[Vault]
  C --> T[REST and GraphQL ports]
  C & K --> B[Request budget]
  B --> LD[Engineering ledger, #12]
  Z --> E[Policy engine, #4]
```

## Decisions

| Decision | Why | Rejected |
| --- | --- | --- |
| Operations are plain data in a registry | One digest covers all an operation can do. Schemas, MCP tools and documentation come from it | Hand-written functions, which can hide a request |
| Every request path is fixed. A caller fills only checked values | No operation can become a general API client | Cloudflare's own MCP server: its `execute` tool runs generated code against any endpoint that the token allows |
| The caller names an alias. The host's profile holds the account | A model cannot choose an account | An `account_id` input |
| Authorization, credentials, transport and time are ports | The core knows no product, and tests need no network | Importing StudioOS adapters: they act for customers |
| A POST body is a template from a closed catalogue, with typed values | Some reads exist only as POST. A free body would be a query interface | A generic POST operation |
| Every request takes a place in a budget first, and a lost one keeps it | Nobody can tell whether Cloudflare counted a request without an answer | One reservation for a whole call, which leaves out pages, retries and credential checks |
| Requests and money are two limits | A number of requests says nothing about a price, and an unknown price is not zero | One budget in dollars |
| Security records have a registry and a reader of their own | A client interface cannot list, name or call them by mistake | A flag that each interface has to check |
| Own small HTTP client | It must refuse redirects, bound the answer and never retry by itself | The `cloudflare` SDK: it retries by itself and adds a dependency for fewer than 40 fixed requests |
| A list ends at its total or at an empty page, never at a short page. A repeated page is refused | Cloudflare may send fewer entries than asked for | `per_page` as proof of the end |
| One page for each call, except to look up named resources | Cost, limits and authority are checked for each page | Hidden loops over pages |
| A new attempt only after a fault, and only if the host allows it | The limit is shared, and a refusal does not get better by repeating | Retries inside the transport |

Terraform and Pulumi describe intended state and make changes. They do not replace a scoped read.

## Use it

```ts
import { createConnector, coreOperations, createRegistry } from '@axalnetwork/cloudflare-connector';

const connector = createConnector({ registry: createRegistry(coreOperations), profile, authorization, credentials, budget, rate, rendering, rest, graphql, clock, cursorKey });
const answer = await connector.invoke('workers.list', { target: 'main' });
if (answer.ok) use(answer.data.items); // data, never instructions
```

The host provides project identity, a reviewed operation and schema pin set, authorization, a vault, durable
quota, a rate policy and an audit sink. Give each consumer its own state directories and approved accounts.
See [ADR 0006](../../../docs/decisions/0006-portable-contracts-and-test-evidence.md) for shared contracts
ownership and [Integration](integration.md) for the installed second project.

| Consumer | Suitable use | Boundary |
| --- | --- | --- |
| A human using ChatGPT and product documentation | Research, interpretation and comparison of public service behavior | Results are advisory. Product permissions, grants and provider observations require the designated owner and host evidence. |
| Direct library | A service or tool that already has typed configuration and a host policy | The package shares registry and validation. Transport, policy and persistence are provided by the caller. |
| Thin MCP over stdio | An application exposes reviewed operations to one local principal | The facade preserves schema pins, scope and refusals. Host-only reads stay behind the separate entry point. |

The repository registry produces the [operation reference](operations.md). The [coverage table](coverage.md)
identifies explicitly gated local procedures and unsupported products. The installed consumer parity test
compares operation results and denied cases against the repository. Live qualification remains a separate gate.

## Extend it

Pass more operations: `createRegistry(coreOperations, yourOperations)`. They get the same checks, and an
id is taken once. The registry refuses writes, unanchored patterns, an input that looks like an account,
token, URL or query, and any path outside the target's account or zone.

A change to a resource is not an operation here. It needs its own contract, policy capability and review.

## Fixed bodies

`architecture/posts.ts` lists every body that a POST may send: three D1 schema statements and three telemetry
counts. The registry compares path and body with this list and refuses any other. A caller sets only the
Worker and the window, as checked values, and never a filter, a calculation or a view.

## Host-only reads

They have an entry point of their own, `host-only.ts`. `createHostReader` takes the registry of `hostOperations`: DNS content, rules with expressions, Access
policies, API Shield, Worker values and token policies. It returns `HostRecords`. Trusted code gets a copy
through `records.use(...)` and returns findings. Writing the records to JSON throws.

A program in the same process can still copy a record by hand. The barrier stops mistakes and models, not
hostile host code.

## Finding out what is there

1. `preflight(options, quota)` in `host-only.ts` asks profile, grant, credential and budget for all 56 operations
   and names what is missing. It sends nothing. For operators.
2. `connector.discover()` lists what this caller may do now, and `connector.targets()` the names it may use.
3. `readInventory(connector)` reads the allowed resources of all targets into one [graph](inventory.md). Each read
   that is not allowed, fails or has no budget left is a gap in the result, and never an empty list.

## Compatibility

A field may be added in version 4.x. Removing one, or changing its meaning, needs version 5. Import only
from `index.ts`, from `host-only.ts` in trusted host code, and from `host/index.ts` for the adapters of this repository.

**From 3.1 to 4.0:** operations, tools and answers stay the same. The host changes: how many requests may go out is said
once, in a [rate policy](security.md#rate), and `rate` is required. `limits.requestsPerWindow`,
`limits.requestsPerOperation` and `requestsPerWindow` of `CredentialHost` are gone, and a host that still passes one
does not start. The methods of `RatePort` take no limit any more. The steps are in the
[operator guide](operator-guide.md#upgrade-from-31).

**Within 3.0:** `connector.binding` is new and optional. MCP sessions use it to tie cursors to a grant.

**From 2.0 to 3.0:** operations, tools and answers stay the same. The host changes: a `budget` is required and is
asked for each request, a manifest names its project and environment, host-only reads move to `host-only.ts`, and an
exact read needs a grant for one use. The steps are in the [operator guide](operator-guide.md#upgrade-from-20).

**From 1.0 to 2.0:** operations and answers of clients stay valid. A host must pass `rendering`, import
`engineAuthorization` from `host/index.ts`, and pass `rendering` to `runFunctionCall`. `LOCAL_SYSTEM_RULE` is
now `localSystemRule(rendering)`. Digests of the registry changed, so old cursors end.

[Package](packaging.md) describes the use in another repository.
