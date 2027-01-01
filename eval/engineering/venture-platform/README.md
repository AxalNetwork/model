# Venture engineering repair development benchmark

The 24 authored cases cover React state, TypeScript value contracts, Hono routing and roles, D1 queries and retries, Worker retry and binding behavior, agent orchestration, security controls, and venture workflow UX. There are three cases per family. React, Hono and Worker use small component replicas. D1 cases use disposable in-memory SQLite. The case source and behavior specification live in `subjects.ts` and `oracles.ts`.

```sh
node --disable-warning=ExperimentalWarning eval/engineering/venture-platform/benchmark.ts > repair-development.json
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test eval/engineering/venture-platform/benchmark.test.ts
npm run check
```

The benchmark uses the existing runner for fresh before and after trials, with allowed source paths, protected tests, and exact before, oracle, and patch digests. It runs only built-in synthetic code and uses the process backend. Each variant runs the complete test plan for its fixture. The repository's full suite remains a separate required check. The receipt contains timings and stable outcome digests. Node and host conditions affect time to reproduce. No model or paid service runs and the receipt gives zero model credit. Review and deployment decisions are outside the development receipt.

The first author replay reproduced 24 of 24 defects, accepted 24 reference changes and two alternate correct changes, and rejected 24 planted false fixes. The 24 reproduction steps took a median of 623 ms and a p95 of 852 ms on the shared Cloud host under concurrent load. The receipt reports reference-arm wall time per accepted reference, including failed attempts in that arm. No model cost per accepted change was measured.

## StudioOS chronology

[history.json](history.json) records exact first parents and merge SHAs for five public repairs. Four rows have commit metadata only. For #11072, the before, merge and fresh main versions of `scripts/ci/run-counted-tests.mjs` were compared by digest. The observed product main was `6b0a28e6a78031b07421f0fbbe21baac99e220a3`. Running the exported pure `verdict` function with synthetic counts confirmed the original skipped-suite bug and its repair. The current function returns zero diagnostics for a fabricated contradictory row with one failed leaf and exit zero. This exercises the count contract. The historical Node 22 process behavior was unavailable. The model-side counted-run guard already rejects the contradictory counts.

To repeat that source-only comparison, place the three exact versions of the module in a disposable local directory using read-only Git access, then verify the digests against the manifest. Import only the three verified modules and call `verdict([absoluteSyntheticPath], { [absoluteSyntheticPath]: row }, exitCode)`. Start with `{tests:1, failed:0, skipped:0, todo:0, skippedSuites:0, todoSuites:0}` and vary one field as listed in the manifest. The diagnostics arrays are ordered before, after, and observed main. Do not execute the product CLI or workflows.

## Independent holdout handoff

For a future qualifying pack, a separate controller must precommit the source cutoff, case family, affected module, exact base commit and tree, allowed diff paths, hidden oracle commitment, expected minimal effect, rights, and the grading protocol. Split by module family, time and near-duplicate repair pattern. Keep repeated symptoms, renamed copies and equivalent historical patches together. Exclude every public development fixture, opened incident label, public solution, and source observed after that case's cutoff. Reject source drift and ambiguous or missing timestamps. Use the existing GitHub reader's evaluation view for history and the graph for ordering only. Keep the full required replay inventory.

Keep reference patches, private labels and expected side effects with the independent controller. Use the runner's signed real-case admission and reviewer view, verified sandbox, and independent review. A qualifying oracle needs evidence on both before and after, should accept alternative correct fixes, and should reject planted behavior changes, missing checks, or extra effects. Keep synthetic metrics distinct from recorded CI and any separately approved inference. No independent sealed pack, authorized real-model run or real-model comparison is part of this receipt.
