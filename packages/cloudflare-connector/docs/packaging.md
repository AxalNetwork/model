# Package

**Status:** works from local tarballs, in a clean consumer without a network. Issue #68. Nothing is
published, and no license has been granted: both packages are `private` and `UNLICENSED`.

| Package | Version | Contains | Depends on |
| --- | --- | --- | --- |
| `@axalnetwork/engineering-contracts` | 1.0.0 | errors, time, canonical JSON, digests, schema compilation, secret scan | `ajv` 8.20.0 |
| `@axalnetwork/cloudflare-connector` | 2.0.0 | connector, host reader, credential host, inventory, MCP server; an offline test kit under `/testing` | the contracts, exactly 1.0.0 |

They need Node 22.24 or 24. The contracts belong to S01. Where the repository has its own `scripts/pack.ts`
(on the branch for Wave 5, not merged yet), their tarball comes from there. Without it, the pack script
builds them from the same files in `src/shared`. The digests of the two ways differ, so use one of them.

## Build and install

```bash
node packages/cloudflare-connector/tools/pack.ts /tmp/connector-packages
```

It prints both tarballs with their SHA-256. In the other repository, keep the tarballs outside Git and name
them in `package.json`:

```json
{ "dependencies": {
  "@axalnetwork/engineering-contracts": "file:../packages/axalnetwork-engineering-contracts-1.0.0.tgz",
  "@axalnetwork/cloudflare-connector": "file:../packages/axalnetwork-cloudflare-connector-2.0.0.tgz"
} }
```

Compare the digests with the ones you were given. The lockfile of npm then keeps them.

## What a host brings

The package reads no file, environment variable or vault by itself, and it opens no connection until a host
gives it a transport.

| Port | Decides | In this repository | In the package |
| --- | --- | --- | --- |
| `authorization` | who may read what | `host/engine-port.ts`, on the policy engine | none, write your own |
| `credentials` | which token, and whether it is verified | | `CredentialHost` with `commandVault` |
| `rendering` | how a model sees untrusted data | `brokerRendering` in `host/index.ts` | none, write your own |
| `rate` | how fast | | `MemoryRate`, `SharedState` |
| `audit` | where entries go | the log of the policy engine | the authorization port |
| `budget` | what a task may spend | not connected yet | none, optional |
| `rest`, `graphql` | the network | | `createHttpTransport({ fetch })` |
| `clock`, `cursorKey`, `profile` | time, cursors, scope | [host.ts](../examples/host.ts) | `systemClock` in the contracts |

There is no default for authorization or rendering. Without them, the connector does not start.

The examples [app.mts](../examples/consumer/app.mts) and [server.mts](../examples/consumer/server.mts) show an
application and an MCP server in another repository. The test kit is synthetic: never use
`SyntheticAuthorization` with a real token.

## What is tested

`testing/package.test.ts` builds both tarballs, installs them with npm offline into an empty folder, checks
the types, runs both examples, and compares tool schemas and the answers of every operation in seven
situations with this repository. It also checks that no file names a path of the repository or holds a secret.

## Changes

- A digest changes with any change of code, TypeScript or npm. Build from a named commit.
- To go back, install the earlier tarball. A shared state file of version 2.0 has no migration yet.
- Do not add a `package.json` below `packages/` in this repository. It would cut other modules there off from
  the `#shared` alias. The pack script writes the manifests into its output folder.
