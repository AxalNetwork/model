# 0006: Portable contracts and test evidence

**Status:** proposed. **Issues:** #2, #16, #17, #19, #68.

## Portable contracts

1. The pure part of `#shared` is `@axalnetwork/engineering-contracts`, a private workspace package: records, schemas,
   validation, digests, clocks, error codes and the secret scan. `#shared` exports it again, so nothing else changes.
2. `contracts/v1/` stays the source of truth. The package carries generated copies of the schemas and types.
3. A workspace package may import Node, its listed dependencies and itself. It must not use `#shared` or a root folder.
4. `npm run pack` compiles and packs workspace packages, because Node does not run TypeScript below `node_modules`.
   Nothing is published.

## Test evidence

1. A test receipt names its tests before the run. It counts only if each one reported exactly one pass, in a file that
   ran to its end. An exit code alone never counts.
2. The sandbox and the trial runner give the same id to the same test, and `testRunProblem` in `#shared` is the one rule.
3. A trial becomes handoff evidence only as a signed replay. The host asks for it with a challenge and keeps the case and
   the patch. The handoff runs `verifyReplay` against that copy at every use, so the receipt never says what it proves.
4. The sandbox's `PatchManifest` is the one identity of a change. The runner's `ChangeSet` is converted to it from the raw
   objects of the base commit, never back.
5. The handoff packet has version 2.0.0, because it now lists the named tests.

## Consequences

An older receipt has no named tests, so it is refused and the tests run again. Code in the same process as its test can
still deceive that test. Hidden tests and a reviewer who reads the change stay necessary.
