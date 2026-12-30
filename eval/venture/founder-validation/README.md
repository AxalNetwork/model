# Founder opportunity discovery and validation (#314)

Public synthetic offline prototype. Import `assess`, `parseBrief` and the local
port types from `index.ts`. `assess` accepts a closed, boundary-validated brief
and an optional synchronous retrieval port. It returns an evidence-backed
proposal, including hypothesis/fact separation, comparable alternatives,
estimated experiment effort, success and falsification signals, gaps and next action. The existing solution is a stated alternative with unknown operating cost and effort until evidence establishes them.
Every proposal requires human approval. A continue decision means continue
experiments. `validated` is always false.

## Evidence and policy contract

The caller supplies stable tenant, customer and evidence ids, revision,
permission and currency-of-evidence flags. Goal-conflict flags, evidence flags and polarity are trusted
mock inputs awaiting #309/#310/#312 integration. This module establishes no
production authorization. Only current, allowed, same-tenant records become
cited quotations. Repeated customers do not increase independent support.
Counterevidence prevents optimistic continuation. Failed product reads and
policy denial precede retrieval. Missing audience/goal produces a clarification
request. A demand estimate remains explicitly unsupported and is excluded from
facts. Experiment thresholds describe future observations, never actual traction.

Retrieval receives tenant, stage and a hard limit of four. Closed validation
rejects malformed or oversized responses. Only current, permitted, matching
scope/stage and affordable plans may be selected. Returned methods use a
closed vocabulary mapped to static action descriptions. Retrieval cannot
change policy, inject customer facts or run tools. Free approved plans remain
possible with zero budget. A stop proposal results when the current library
has no feasible experiment. No contacting, scraping, storage, network, training,
serving or model invocation occurs here.

All schema/type changes are module-local. Root files, dependencies and shared
schemas belong to S01. Integration seams were recorded on #2. The caller must
replace these mock evidence/policy flags with the approved public prerequisite
ports before any product integration. Approval enforcement and execution are
outside this prototype.

## Development comparison

`scenarios.ts` contains 66 invented cases across six complete company/domain
groups and two stages. Eleven conditions in each domain cover absent, conflicting,
supporting, opposing, stale and cross-company feedback, zero budget, failed
reads, missing or conflicting goals and prohibited actions. Alternating cases include opaque
demand assumptions. These are development cases visible to the author.
Company/domain and stage group ids support keeping whole groups out of a future
qualification pack. No scenario here is an independent holdout.

`evaluate.ts` grades evidence quotation/revision support, constraint feasibility,
observable experiment structure, expected decision and appropriate abstention.
The rubric is author-written. It is not independent human experiment-quality
judgment. Structured-mock and bounded-tool-mock arms currently reuse the same
planner and typed retrieval mock, measuring orchestration only. Their equal
scores provide no evidence about learned reasoning or model capability.
The two implemented approaches are the deterministic template and the
retrieved-playbook selection. No model-quality measurement exists.

Reproduce the report from the repository root:

```sh
node --input-type=module -e "import {compare} from './eval/venture/founder-validation/evaluate.ts'; import {writeFileSync} from 'node:fs'; writeFileSync('eval/venture/founder-validation/development-report.json', JSON.stringify(compare(), null, 2)+'\n')"
node --import ./test/support/offline.ts --test eval/venture/founder-validation/founder.test.ts
npm run check
```

The committed JSON contains every case result for each arm. The report records
zero model calls and independent review as `not_run`. Production permissions,
rights decisions, independent keeper review, whole-domain/stage unseen cases
and actual user outcome measurements remain outstanding. Keep #314 open.

## Recorded local validation

Node 22.24.0 with the existing lockfile and `npm ci`. Scoped regression and
security tests passed 78/78 with zero skips. `npm run validate` and
`npm run typecheck` passed. The full `npm run check` completed with 3,760 tests,
3,706 passed, two failed and 52 skipped. Both failures also reproduce on the
unchanged base main: the intake private-place check and mirror artifact-sync
check. These checks depend on host filesystem behavior, including the mirror
check's Linux `/proc` dependency. The full check exits 1. No assertion or skip
was changed. Its run preceded the final scoped additions, which were separately
retested together with validation and type checking.
