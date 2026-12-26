# Contributing

1. Pick an issue in your ownership row in [AGENTS.md](AGENTS.md). Read its scope and acceptance tests.
2. Branch from `main`, or from the exact commit of the PR you depend on.
3. Write the tests from the issue first, including the refusals.
4. Run `npm run check`.
5. Open a draft PR. Mark it ready when its acceptance tests pass.

## What a PR says

- The issue, and which acceptance items it meets and does not meet.
- The base commit, any unmerged PR it depends on, and the StudioOS commit it was written against.
- The commands you ran and what they printed. List anything skipped.
- Known limitations.

Use `Refs #n` until every acceptance item, including independent review, is met. An issue closes on
evidence, not on a merge.

## Changing a shared contract

The schemas in `contracts/v1/` are the source of truth. Edit the schema, run `npm run generate` and
commit the result. [ADR 0004](docs/decisions/0004-contract-versioning.md) says which changes need a
new version. Comment on #2 first if you do not own the contracts.

## Dependencies

Each dependency needs a reason. Versions are exact and install scripts are off (`.npmrc`). Prefer the
Node.js standard library.
