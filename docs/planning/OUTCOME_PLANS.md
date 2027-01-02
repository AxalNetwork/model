# Venture outcome plans and source contract checks

The request planner takes a failed synthetic or aggregate outcome and matches it to a role capability on an exact StudioOS graph. It returns an `axal.venture-outcome-plan/1` document with hypotheses, discriminating tests, acceptance criteria, source references, database contracts and an optional GitHub proposal. The proposal uses the existing planning and backlog rules, including ownership, claim checks, risk, freshness and bounded duplicate retrieval. An incomplete duplicate search defers a proposed new issue. The planner follows a recorded rename to check ownership under earlier names and distinguishes issues with different explicit HTTP methods or paths.

## Outcome evidence

Pass a capability id, persona, source commit, corpus type and structured stage observations. Each observation carries a digest rather than a message, payload or customer record. The observations distinguish missing inputs, stale or unsupported retrieval, an unavailable or invalid model, an expected policy refusal, a product contract discrepancy and an interaction that blocks a task after a valid response. Competing observations leave the cause open. A UX hypothesis needs a passing product control and an allowed policy control.

A verified product defect requires a trusted local verification port. Its receipt must identify the same commit, capability, mounted route and evidence digest. It must cite a synthetic test in the pinned repository and record a failing case with a passing control. An outcome packet alone cannot supply this receipt. The CLI has no verification port. It can produce an unverified product hypothesis and its tests from a reported discrepancy. An expected policy refusal proposes no defect and includes a negative case that checks the effect log. Tests found in source and candidates supplied by the graph have separate evidence classifications.

A matching source contract audit adds the provider or database regression checklist and the existing product issue reference. A matching schema-change brief adds rollback advice. Both are pinned to the same graph or candidate as applicable. A database statement rejected on a declared schema cannot produce even a partial result row. The application may catch that error and return an absent value. State changes in a rollback still require their own migration and a verified recovery path. For a bidirectionally incompatible migration, the technical brief now requires an intermediate-schema rehearsal before expand, switch and contract.

## StudioOS source comparison

Checked model base `fedf1f2a412c7d278d10a349fe1b0c2b30aa8ab1` against historical StudioOS `aae0365e7eb92f4d31ac0e2b7bd9dee8bbbd3dba` and StudioOS `26758be7c1f7303d26a01ad7bc4c48ad732028cf` and refreshed StudioOS `6b0a28e6a78031b07421f0fbbe21baac99e220a3`. Both product reports were open when checked. A local merge-tree check against refreshed model main `cad2e2ebefd9c76889c6b628342743a678e50c40` reported no conflicts. The comparison uses source declarations and in-memory synthetic regressions. Live D1 schema, deployed behaviour, billing events and payments were outside the review.

### Financial model to Demo Day deck

The route bootstrap declares `assumptions_json` and `computed_json`. The current deck read still requests `inputs_json, computed_json` and catches the rejected query as a null row. The entire result is therefore unavailable on that bootstrap schema, including the saved computation. The graph reaches the apply-method, deck autofill and project spinout-deck routes. A legacy installation can retain `inputs_json` alongside `computed_json`, which is why the result is revision and schema dependent. The older placeholder migration by itself lacks `computed_json`. The SQLite fixture covers both valid projections, an absent row, malformed output, a missing field, zero and 12 months. A product regression also needs to check the rendered value and provenance. [Bootstrap declaration](https://github.com/AxalNetwork/StudioOS/blob/6b0a28e6a78031b07421f0fbbe21baac99e220a3/cloudflare-worker/src/routes/financials.ts#L72-L83) · [Deck query](https://github.com/AxalNetwork/StudioOS/blob/6b0a28e6a78031b07421f0fbbe21baac99e220a3/cloudflare-worker/src/services/decks/axalSpinoutDemoDay.ts#L780-L783) · [StudioOS #11240](https://github.com/AxalNetwork/StudioOS/issues/11240)

### Retired invoice preview API

The reviewed wrapper still pins `2026-04-22.dahlia`. The current source still sends four `GET /invoices/upcoming` calls across billing overview, subscription swap preview and two branches of checkout quote. The overview and quote paths can lose their preview value, and the subscription swap preview returns a distinct error. One computed call path remains unknown and is excluded from the four mismatches. The diff marks a call as resolved for the reviewed source contract only when it can match the old call to one replacement with supported form keys at the corresponding source branch. Swapping the endpoint while retaining old subscription fields keeps the finding open. Dynamic fields, unfamiliar versions and price or timing behaviour need further evidence. A valid preview result does not establish a payment. [Current API version](https://github.com/AxalNetwork/StudioOS/blob/6b0a28e6a78031b07421f0fbbe21baac99e220a3/cloudflare-worker/src/routes/billing.ts#L96-L103) · [Basil changelog](https://docs.stripe.com/changelog/basil) · [Create Preview](https://docs.stripe.com/api/invoices/create_preview) · [StudioOS #11194](https://github.com/AxalNetwork/StudioOS/issues/11194)

### Migration impact on the two pins

The change brief from the historical pin to `26758be7c1f7303d26a01ad7bc4c48ad732028cf` found 83 declared changes, 40 definite compatibility findings, 220 probable findings and 167 unknown findings. It produced 507 source walks from 217 statements. Twenty walks were complete and 491 were unresolved or left out. It reported a provisional migration-first order with unknown evidence. Neither the order nor a definite SQLite incompatibility on a particular Worker/schema pair establishes the state of a running product. The compatibility matrix and retained gaps are the inputs to rehearsal.

The refreshed pin's clean and incremental graphs match at `sha256:3bd8417020a27970ddf3f808b802e951939831714ef6f6ffcb16d9e7e334ee42`. The incremental build parsed 111 files and the clean build parsed 20,052.

The first pin pair also produced the same change brief from a clean candidate graph and from an incremental candidate graph. Its digest is `sha256:7f2222f505d8a72350c4ec83fb0c0a122d5c0c720649667576958aa62c229827`.

The historical-to-refreshed brief recorded 113 declared changes, 40 definite compatibility findings, 297 probable findings and 168 unknown findings. It produced 616 walks, with 20 complete and 600 unresolved or left out. The proposed migration-first order still has unknown evidence. Report digest `sha256:adf9264bdb0bff38c630644632c8faa88bf04a33dc3868f4b847ba83505f4de6`.

## Reproduce

Build each product graph with the mirror in offline mode. Keep the product snapshots, graph databases and generated reports in the authorized workspace. Set `MIRROR`, `OLD`, `PIN`, `OLD_GRAPH`, `PIN_GRAPH`, `MANIFEST` and `OUT` to those pinned inputs and private outputs.

```sh
node src/planning/technical/product-contracts.ts "$OLD" --git-dir "$MIRROR" --graph "$OLD_GRAPH" > "$OUT/old.json"
node src/planning/technical/product-contracts.ts "$PIN" --git-dir "$MIRROR" --graph "$PIN_GRAPH" > "$OUT/current.json"
node src/planning/technical/product-contracts.ts compare "$OUT/old.json" "$OUT/current.json" > "$OUT/diff.json"

node src/planning/spec/cli.ts outcome --git-dir "$MIRROR" --graph "$PIN_GRAPH" --manifest "$MANIFEST" \
  --outcome "$OUT/outcome.json" --capabilities "$OUT/capabilities.json" --contract-audit "$OUT/current.json" \
  --backlog "$OUT/backlog.json" --as-of "$AS_OF"
```

The example below is a synthetic outcome observation. Set the commit to that of the loaded capability snapshot and the evidence to the digest of an admitted observation. Applications can call the exported `planOutcome` with their own trusted local receipt lookup.

```json
{
  "commit": "6b0a28e6a78031b07421f0fbbe21baac99e220a3",
  "capability": "founder-demo-deck",
  "corpus": "synthetic",
  "persona": "founder",
  "observations": [{
    "probe": "product",
    "result": "contract-failed",
    "evidence": "sha256:0000000000000000000000000000000000000000000000000000000000000000"
  }]
}
```

For the synthetic benchmark and independent SQLite checks:

```sh
node --import ./test/support/offline.ts --test src/planning/spec/test/outcome.test.ts src/planning/spec/test/plan.test.ts \
  src/workflows/map/test/studioos-contracts.test.ts src/graph/test/schema.test.ts src/planning/technical/test/change.test.ts
```

The outcome corpus contains 30 cases across six synthetic workflow areas and four roles. It produced 30 correct cause classifications, found the expected path in the first five for 30 cases and the expected test file for 26. The naive failed-contract flag produced three false defect classifications. The planner produced zero on these fixtures. Author-measured planning p95 was 25.6 ms. In a separate 24-case duplicate check, the planner deferred 12 same-route matches and recorded zero false duplicates across 12 different-method lookalikes. The 1,000-record fixture took 63 ms and made 60 local repository reads. It issued no network requests. Time to reproduce in the product and independent reviewer approval remain open. Session 14 can supply the existing graph and capability ports without a new shared contract.

| Issue | Verified | Remaining |
| --- | --- | --- |
| #28 | Rechecked the four existing request examples and added renamed ownership, route-specific duplicate and partial-backlog protections. | Independent backlog and lease review. |
| #98 | Verified the SQL result contract, migration sequence collisions, binding isolation and a staged rollback rehearsal on fixtures. Replayed the pinned StudioOS source pair. | Live migration state and review of unresolved compatibility evidence. |
| #275 | Reproduced the exact rejected projection on a compatible synthetic replica of the current declaration and traced its three affected routes. Tested a compatible legacy shape, an absent row, malformed output and zero. | Product owner validation of direct generation, autofill, field mapping and provenance. |
| #279 | Rechecked four retired preview call sites across both pins. Verified synthetic replacement, old versions, unknown methods and legacy form-field handling. | Product owner validation of proration, tax, discounts, currencies and preview isolation. |
| #324 | Verified classification, evidence joins and duplicate blocking on 30 synthetic outcomes, and generated source-linked product examples and a synthetic issue draft. | Four expected test files fell outside the first five. Independent scoring and review of real aggregate evidence remain open. |

## Verification

The final Node 24.24 focused run passed 254 tests with zero skips and cancellations. Generated contract validation, fixture verification and typecheck passed. On Node 22.24, the repository-wide `npm run check` returned 4,255 passes, 32 failures and 35 skips out of 4,322 tests. The failure and skip names match the base run. The host runner fixtures include a namespace backend startup failure. The full run began before the final proposal evidence fields, which are covered by the final focused run.

The verification tools produce proposals and evidence files only. Reverting the model change removes the read-only planning and reporting additions without changing product code or data.
