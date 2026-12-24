# What intake, retrieval, memory and research need from other sessions

Draft for the owners of the shared contracts. Until a published version exists, these modules use the
local types named here and synthetic fixtures.

## Root tooling and `contracts/v1/` (issue #2)

- Root `package.json` with `"type": "module"` and Node 22.18 or later, the first release line that runs
  TypeScript without a flag by default. The modules use Node built-ins only.
- TypeScript options: `strict`, `noUncheckedIndexedAccess`, `erasableSyntaxOnly`,
  `allowImportingTsExtensions`, `noEmit`.
- Test command that covers `src/**/*.test.ts`:

```bash
node --test 'src/**/*.test.ts'
```

| Contract | Local type today | Fields these modules rely on |
|---|---|---|
| `SourceRef` | `ManifestEntry` in `src/intake/manifest.ts` | source key, revision, content digest, locator within the source |
| `Decision` | `RightsDecision`, `Adjudication` in `src/intake/types.ts` | subject bound by digest, verdict, preparer, reviewer, evidence, expiry |
| `Claim` | planned in `src/retrieval/` | text, cited spans, support judgement |
| `Review` | planned in `src/memory/` | reviewer distinct from author, verdict, reviewed digest |
| `OperationReceipt` | planned in `src/research/` | reserved and actual cost, outcome, UTC |

Requests: a claim must be able to cite several spans; a decision must be able to name the use it covers;
`sourceSha` should be optional for private research, which has a revision and no commit.

## Code graph (issue #8)

Read only, at one commit. Retrieval needs, for each node: a stable id, kind, path, start and end line,
commit, content digest, symbol name and text. For each edge: from, to and type. A query at a commit the
graph does not hold must fail rather than answer from another commit.

## Evaluation cases (issue #5)

Retrieval needs frozen cases with a question, the expected source spans, whether abstention is the right
answer, and a declared split. Sealed cases should reach the scorer only, never the index or the memory.

## Identity (issue #4)

Admission and rights both depend on two people being different. These modules compare principal strings.
They need an authenticated principal to replace that.
