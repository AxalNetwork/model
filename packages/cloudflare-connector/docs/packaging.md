# Package

**Status:** works from local tarballs, in a clean consumer without a network. Issue #68. Nothing is
published, and no license has been granted: both packages are `private` and `UNLICENSED`.

| Package | Version | Contains | Depends on |
| --- | --- | --- | --- |
| `@axalnetwork/engineering-contracts` | 1.0.0 | errors, time, canonical JSON, digests, schema compilation, secret scan | `ajv` 8.20.0 |
| `@axalnetwork/cloudflare-connector` | 4.0.0 | three entry points, see below | the contracts, exactly 1.0.0 |

The tested Node versions are 22.24.0 and 24.24.0. The connector manifest uses the shared runtime policy
maintained by Session 01. The contracts tarball comes from the root `scripts/pack.ts` unchanged by the connector
builder. Read this guide and the linked runbooks at the recorded build
commit in the [source repository](https://github.com/AxalNetwork/model/tree/main/packages/cloudflare-connector/docs).

| Import | For |
| --- | --- |
| `@axalnetwork/cloudflare-connector` | connector, credential host, request quota, inventory, MCP server |
| `…/host-only` | trusted host code: security records and `preflight`. Never give it to a client |
| `…/testing` | synthetic accounts, grants and credentials, and checks for your own vault |

Node refuses any other path into the package. The names of each entry are recorded in
`contracts/public-exports.json`, and a test fails when one changes.

## Build and install

```bash
node packages/cloudflare-connector/tools/pack.ts /tmp/connector-packages
```

It prints both tarballs with two digests. `sha256` is of the file. `content` is over the files inside, and stays
the same with another version of npm. In the other repository, keep the tarballs outside Git and name
them in `package.json`:

```json
{ "dependencies": {
  "@axalnetwork/engineering-contracts": "file:../packages/axalnetwork-engineering-contracts-1.0.0.tgz",
  "@axalnetwork/cloudflare-connector": "file:../packages/axalnetwork-cloudflare-connector-4.0.0.tgz"
} }
```

Compare the digests with the ones you were given. Use exact versions and generate a consumer lock before
testing a clean install from that lock:

```bash
npm install --package-lock-only --offline --ignore-scripts
npm ci --offline --ignore-scripts
```

The cache needs the locked contracts dependencies, including Ajv's transitive packages. For an empty cache,
the installed rehearsal stages those dependencies as local tarballs from an offline root installation. Each
synthetic consumer uses relative tarball pins, a separate cache and a lock checked for exact package names,
versions and integrity. The installed bytes are checked against the tarball content digests. A missing tarball,
dependency or mismatched digest stops before an operator starts a connector.

## What a host brings

The package reads no file, environment variable or vault by itself, and it opens no connection until a host
gives it a transport.

| Port | Decides | In this repository | In the package |
| --- | --- | --- | --- |
| `authorization` | who may read what | `host/engine-port.ts`, on the policy engine | none, write your own |
| `credentials` | which token, and whether it is verified | | `CredentialHost` with `commandVault` |
| `rendering` | how a model sees untrusted data | `brokerRendering` in `host/index.ts` | none, write your own |
| `rate` | how many requests may go out in a window | | `SharedState` for a host, `MemoryRate` for one process. Both need a [rate policy](security.md#rate) |
| `audit` | where entries go | the log of the policy engine | the authorization port |
| `budget` | how many requests a grant may send, and what they may cost | `ledgerBudget` in `host/ledger-port.ts`, on the ledger of #12 | `RequestQuota`, for requests only |
| `rest`, `graphql` | the network | | `createHttpTransport({ fetch })` |
| `clock`, `cursorKey`, `profile` | time, cursors, scope | [host.ts](../examples/host.ts) | `systemClock` in the contracts |

There is no default for authorization, budget, rate or rendering. Without them, the connector does not start.

To add it to a project of your own, follow [Integration](integration.md). The examples [app.mts](../examples/consumer/app.mts) and [server.mts](../examples/consumer/server.mts) show an
application and an MCP server in another repository. The test kit is synthetic: never use
`SyntheticAuthorization` with a real token.

## What is tested

`testing/package.test.ts` builds both tarballs, installs them with npm offline into an empty folder, checks
the types, runs both examples, and compares tool schemas and the answers of every operation in seven
situations with this repository. It also checks that no file names a path of the repository or holds a secret,
that two builds of one tree are equal, and that only the three entry points can be imported.

`testing/second-project.test.ts` uses a separate synthetic Git repository with its own project, accounts, rules
and state files. It checks a migrated predecessor-state fixture through the installed entry point. The
[installed transition rehearsal](operator-guide.md#installed-31-to-40-rehearsal) additionally builds and runs
the exact historical binary. It returns a sanitized installation and transition receipt with both package digests.

## Before a release

Nothing here is a release. A version may leave this repository only when all of these are true:

- [ ] The owner chose a license. Now it is `UNLICENSED`.
- [ ] The owner approved a registry or another way to hand it over. Now `private` blocks `npm publish`.
- [ ] Somebody other than the author reviewed the exact commit.
- [ ] CI passed on that commit, and a second person built it and got the same `content` digests.
- [ ] The release notes say that no operation is qualified live, or name the ones that are.

## Changes

- A digest changes with any change of code, TypeScript or npm. Build from a named commit.
- For an upgrade from 3.1 or the way back, follow the [operator guide](operator-guide.md#upgrade-from-31).
- Do not add a `package.json` below `packages/` in this repository. It would cut other modules there off from
  the `#shared` alias. The pack script writes the manifests into its output folder.
