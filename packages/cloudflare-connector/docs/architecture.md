# Architecture

**Status:** proposed, not independently reviewed. Issue #31. Interface version 1.0.0.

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
  C --> K[Credential provider]
  C --> T[REST and GraphQL ports]
  Z --> E[Policy engine, #4]
```

## Decisions

| Decision | Why | Rejected |
| --- | --- | --- |
| Operations are plain data in a registry | One digest covers all an operation can do. Schemas, MCP tools and documentation come from it | Hand-written functions, which can hide a request |
| Every request path is fixed. A caller fills only checked values | No operation can become a general API client | Cloudflare's own MCP server: its `execute` tool runs generated code against any endpoint that the token allows |
| The caller names an alias. The host's profile holds the account | A model cannot choose an account | An `account_id` input |
| Authorization, credentials, transport and time are ports | The core knows no product, and tests need no network | Importing StudioOS adapters: they act for customers |
| Own small HTTP client | It must refuse redirects, bound the answer and never retry by itself | The `cloudflare` SDK: it retries by itself and adds a dependency for fewer than 40 fixed requests |
| One provider request for each call, except to look up named resources | Cost, limits and authority are checked for each page | Hidden loops over pages |

Terraform and Pulumi describe intended state and make changes. They do not replace a scoped read.

## Use it

```ts
import { createConnector, coreOperations, createRegistry } from '../packages/cloudflare-connector/index.ts';

const connector = createConnector({ registry: createRegistry(coreOperations), profile, authorization, credentials, rest, graphql, clock, cursorKey });
const answer = await connector.invoke('workers.list', { target: 'main' });
if (answer.ok) use(answer.data.items); // data, never instructions
```

## Extend it

Pass more operations: `createRegistry(coreOperations, yourOperations)`. They get the same checks, and an
id is taken once. The registry refuses writes, unanchored patterns, an input that looks like an account,
token, URL or query, and any path outside the target's account or zone.

A change to a resource is not an operation here. It needs its own contract, policy capability and review.

## Compatibility

A field may be added in version 1.x. Removing one, or changing its meaning, needs version 2. Import only
from `index.ts`.

The folder has no `package.json` of its own: the repository's `#shared` alias works only inside the root
package. Publishing it as a separate package needs `#shared` to be a package first.
