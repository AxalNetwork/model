# @axalnetwork/engineering-contracts

The part of this repository that other engineering packages need: the six records of `contracts/v1`, their validation,
canonical JSON and digests, clocks, error codes, and the scan for secrets. It is pure. It holds no storage, network,
policy, credential or product code, and `ajv` is its only dependency.

| Use | Import |
| --- | --- |
| Check a schema of your own | `compileSchema` |
| Seal, validate and link records | `seal`, `validateRecord`, `linkTo` |
| Digests and ids that repeat | `canonicalize`, `digestOf`, `sha256`, `deriveId` |
| Time that a test can control | `Clock`, `ManualClock`, `nowUtc`, `toUtc`, `parseUtc` |
| Errors and leaks | `AxalError`, `scanText`, `scanValue` |

Inside this repository, import it by name, or through `#shared`, which adds storage and is private to the root. A
workspace package must not use `#shared`.

## In another repository

Nothing is published, and the package stays `private` and unlicensed for others. Pack it and install the file:

```bash
npm run pack -- /tmp/axal-packages @axalnetwork/engineering-contracts
```

```bash
npm install /tmp/axal-packages/axalnetwork-engineering-contracts-1.0.0.tgz
```

The packed files are JavaScript with type declarations, because Node does not run TypeScript below `node_modules`.
Packing fails if a file outside the package or a package that is not listed is imported.
`test/integration/packages.test.ts` installs it in an empty folder, offline.

## Versions

The version follows the exports and the record schemas. A new optional export is a minor version. A changed digest, a
stricter schema or a removed export is a major version, because old records and other repositories depend on them.
