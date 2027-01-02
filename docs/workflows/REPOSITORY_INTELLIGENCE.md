# StudioOS repository intelligence

This refresh uses StudioOS `26758be7c1f7303d26a01ad7bc4c48ad732028cf`. The starting point was the graph, tracer and role inventory merged in model PR #341 for StudioOS `9edbf2311340364da0ff9fbcd40169c7ba75a5d6`. The updated tree contains 24,718 classified entries. The mirror admits 21,887 and explicitly excludes 2,831. The manifest digest is `sha256:6b74368bbeee39ec47a33dbdf4d7126f637cec9a04e2f461f9095050a930ec89`. [StudioOS source pin](https://github.com/AxalNetwork/StudioOS/tree/26758be7c1f7303d26a01ad7bc4c48ad732028cf) · [Model PR #341](https://github.com/AxalNetwork/model/pull/341)

The Worker and frontend directories plus the root Wrangler declaration contain 150 additions and 261 modifications between the two tree pins. Model main at `fedf1f2a412c7d278d10a349fe1b0c2b30aa8ab1` represents 6,116 mounted route records at the old pin and 6,161 at the refreshed pin. That comparison measures product drift. All extractor and tracer comparisons below hold the refreshed StudioOS pin fixed.

## Source boundaries

- Wrangler declares the Worker entry point and D1, asset and queue bindings. The Hono app mounts domain routers and middleware. A route trace uses the owning app, method and mounted path before following the handler and any D1 statement. Binding identity comes from the source configuration. Identically named tables on different bindings remain distinct. [Wrangler declaration](https://github.com/AxalNetwork/StudioOS/blob/26758be7c1f7303d26a01ad7bc4c48ad732028cf/wrangler.toml#L29) · [Hono entry point](https://github.com/AxalNetwork/StudioOS/blob/26758be7c1f7303d26a01ad7bc4c48ad732028cf/cloudflare-worker/src/index.ts#L541)
- The React app defines role workspaces and UI checks. A browser caller can establish a request. Server authorization and sponsor checks need reachable server code, an applicable check and a traceable value at the write. A test may reference a route, send a request or assert a response. These are distinct from an executed test result. [React routes](https://github.com/AxalNetwork/StudioOS/blob/26758be7c1f7303d26a01ad7bc4c48ad732028cf/frontend/src/App.jsx#L2933)
- The agent routing, admission and model terms symbols are source dependencies of the venture inventory. It also names mandates, match scope, advisor access and partner company binding. A definition alone cannot establish that it governs a selected route. Source lines describe declared behavior at this SHA. Deployment and live authorization were outside the read-only review. [AI router](https://github.com/AxalNetwork/StudioOS/blob/26758be7c1f7303d26a01ad7bc4c48ad732028cf/cloudflare-worker/src/services/aiRouter.ts#L1272) · [AI admission](https://github.com/AxalNetwork/StudioOS/blob/26758be7c1f7303d26a01ad7bc4c48ad732028cf/cloudflare-worker/src/services/aiAdmission.ts#L102) · [Model terms](https://github.com/AxalNetwork/StudioOS/blob/26758be7c1f7303d26a01ad7bc4c48ad732028cf/cloudflare-worker/src/services/ai/modelTerms.ts#L123)
- The manifest keeps development source, disabled paths, previews, generated material, archival material and production source distinguishable. Use the same policy for a clean build and an incremental build. The mirror does not require a checkout, product test execution or a live request. [Mirror and graph procedure](../graph/README.md)

## What the index and trace can resolve

The extractor follows lexical bindings through immutable aliases and simple namespace destructuring. A pending dynamic import records a dependency. The extractor needs the awaited module to follow its exports. A same-path query choice can pass through a constant. For a finite computed path, the extractor can read a direct throwing guard using a literal array, a frozen literal array, or a local Set whose references are all membership tests. It records each matching path as a possible request. A local immutable helper with a proven return shape can add headers without obscuring a known method. Mutable lists, runtime path values and methods that depend on arbitrary later spreads stay open. This assumes ordinary JavaScript built-ins. Unguarded lookup tables and URLs received from runtime inputs still require further evidence.

The refreshed source has finite guards in the formation workflow and recorded interviews. The extractor reads two formation steps and four recording actions. The formation choices resolve separately. The four recording actions share one route definition across four concrete mounts. The linker requires distinct route definitions for these alternatives, so that request stays open. The connector client also uses a local helper whose only effect on request options is to supply headers. Both callers with a fixed method retain it. [Formation client](https://github.com/AxalNetwork/StudioOS/blob/26758be7c1f7303d26a01ad7bc4c48ad732028cf/frontend/src/lib/api/formationCases.js#L30) · [Recorded interview client](https://github.com/AxalNetwork/StudioOS/blob/26758be7c1f7303d26a01ad7bc4c48ad732028cf/frontend/src/lib/api/interviewSessions.js#L70) · [Connector request helper](https://github.com/AxalNetwork/StudioOS/blob/26758be7c1f7303d26a01ad7bc4c48ad732028cf/frontend/src/lib/api/connectors.js#L12)

The value tracer uses the exact caller when a value has a call-site citation. An unread pinned caller stays unknown. A 401 on a refusal path no longer fills in an opaque success value. The remaining limits for inferring actor and row ties are listed with the synthetic examples. [Value-flow limits](VALUES.md)

## Edge sampling

The source audit samples resolved requests (5), unresolved requests (4), mounts (4), handlers (4), imports (4), binding uses (4), writes (4) and foreign keys (3) from the Worker and frontend, excluding test files. Within each stratum it sorts the SHA-256 of the compact JSON array `["studioos-source-sample/1", commit, stratum, path, startByte, endByte, target]` and takes the first rows. The author compared the sampled byte ranges with the verified blobs, then read the enclosing request, import, route registration, declaration or SQL and checked its target. Open requests are measured separately from positive-edge precision. This is a fixed sample and an author source review. The broader recall check uses a frozen inventory labelled before this change. [Frozen inventory](../graph/README.md#accuracy)

The 32 sampled sites are identical on the two extractors. The author found source support for all 28 positive edges and reproduced the four open requests. The sample digest is `sha256:bf4250415490d9d175757e7f25b7c4da2ed71511dd580df0472db2fe9f2192e4`. This measures those edges only.

On the refreshed pin, unresolved frontend request edges move from 16 to 15. The remaining requests have computed URLs (9), computed methods (2), a path that could name several routes (3) or no matching mount (1). The source graph has 154 unresolved SQL reads and 29 unresolved SQL writes outside tests. It records 113 agent or MCP tool declarations. Those counts describe what the source graph recognized.

The frozen inventories were rescored at their own StudioOS pin, `cac104bc9730cf2c80942a48e9d924b1fb06a669`.

| Frozen inventory | Symbols found | Dependencies found | Dependency precision |
| --- | ---: | ---: | ---: |
| Inventory, 55 windows | 577/577 | 769/772 | 96.9% |
| Holdout, 34 windows | 241/241 | 566/580 | 96.8% |

Both meet the #8 thresholds of 95% symbol coverage and 90% dependency coverage. The inventories still have extra and missing edges. Human review of the labels and refreshed sample remains open. [Existing review criteria](../graph/REVIEW.md)

The separate frozen tool and middleware inventory at StudioOS `920cb080b13989bc4eee25d7d8b5146d02b85971` recovered 81/81 tool declarations, 81/81 requirements and all 45 labelled middleware uses in order across six routes. Four additional grant predicates are outside the labels' vocabulary. The expected no-route case also matched.

## Clean and incremental builds

The clean and incremental graphs on the refreshed pin returned the same manifest digest and graph digest `sha256:9a9d9a7ad7fac47d8946ff1e5aa61c522d9a3b89cd30b2d008dce06666e35177` with `extract/15+link/11`. The table shows actual work. The parse and link times ran on a shared host alongside tests and sweeps.

| Build at the refreshed pin | Parsed | Linked | Rewritten | Parse wall time | Link wall time |
| --- | ---: | ---: | ---: | ---: | ---: |
| Clean | 20,002 | 20,862 | 20,862 | 216.4 s | 41.9 s |
| Incremental from PR #341's product pin | 491 | 531 | 506 | 28.9 s | 7.8 s |

The final pending-import regression left the measured product and frozen inputs unchanged. A replay scanned 14,307 distinct approved code blobs across the four StudioOS pins and compared both extractor results for all 1,108 blob-and-language pairs containing a dynamic import call. Their facts matched.

## Workflow chains

The same 120 hash-selected endpoints were evaluated at the refreshed pin. The three synthetic golden chains still pass with checked byte ranges and positive joins across three domains. On the real source sample, 16 isolation claims moved from shown to partial after the stricter value tracing. One example depends on a session-cache read whose writer and value origin the trace cannot follow. The three previously complete chains each moved to partial isolation evidence.

| Evidence shown in the 120 cases | Model main | Candidate |
| --- | ---: | ---: |
| Frontend action | 80 | 80 |
| Server authorization | 67 | 67 |
| Database | 81 | 81 |
| Row isolation | 16 | 0 |
| Test assertion | 26 | 26 |
| Complete chain | 3 | 0 |

Both runs have 117 hops and 285 expanded functions at p95. A second run alternated baseline and candidate order across four batches of the same 30 endpoints each. The p95 wall times on that host were 4.05 s for model main and 3.88 s for the candidate. Test assertion counts come from pinned source analysis. [Chain fixtures and completeness rules](CHAINS.md)

### Mutation coverage

Both sweeps completed all 2,860 mutation endpoints without trace errors. They covered the same 7,405 updates and deletes. Unsettled results increased from 2,194 (29.6%) to 3,883 (52.4%). Across matched statements, 1,831 moved from held to unsettled. The largest remaining categories on the candidate are call results (2,172), branch evidence (1,110) and caller provenance (252). One statement can contribute to several categories.

The proposed 15% relative reduction in unsettled flows and the target of more than two complete product chains remain unmet. A complete row claim needs evidence through the successful authentication helper, including any cache origin and the actual caller, as well as a reachable comparison. Treat the sweep as a measure of trace completeness.

## Role capability map

The 32 descriptors use snapshot `sha256:19971082ad2fddd0d74314d8ed80f9de956be4efb3b94f982e908720b8e6c146`. All seven policy symbols have source citations. The table counts descriptors with that form of evidence. A descriptor can have an authorization link or test assertion and still have an incomplete chain.

| Persona | Selected and routed | Frontend | Service | Authorization | Database | Row scope | Test assertion | Complete |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Entrepreneur | 8 | 4 | 8 | 7 | 6 | 0 | 5 | 0 |
| Investor | 8 | 8 | 8 | 6 | 6 | 0 | 4 | 0 |
| Advisor | 8 | 8 | 8 | 3 | 8 | 1 | 0 | 0 |
| Operating partner | 8 | 8 | 8 | 8 | 8 | 2 | 0 | 0 |

The map has 292 unresolved evidence entries, compared with 317 using model `main` at the same StudioOS SHA. Administrator and engineering identities remain outside the venture adapter. None of the selected product descriptors meets the adapter's complete-evidence gate. The fixture tests exercise read, denied, absent, unknown and error outcomes, exact versions and revocable permissions. [Capability contract and selection](VENTURE_CAPABILITIES.md)

The source-only schema comparison between the two StudioOS pins recorded 75 changes and 367 review entries. The role drift report joined zero of those entries to the 32 exact selected mounts, so all 367 remain listed separately in the schema report. The capability drift output marked 32 descriptors for draft review. Its policy citations also changed between pins. The report verified the input graph and manifest digests before attempting the join.

## Issue evidence

| Issue | Verified | Remaining |
| --- | --- | --- |
| #7 | Refreshed the bare mirror, accounted for every tree path and reproduced the manifest with both build modes. Existing mirror regressions passed. | Independent review of the mirror and classification evidence. |
| #8 | Frozen recall thresholds met. Sampled joins supported by verified blobs. Rebuilt TS, JS, JSX, Python and SQL through the existing index. | Review the remaining frozen label differences. Computed targets remain open. |
| #27 | Three complete synthetic journeys and source coverage of the refreshed Worker, frontend, D1 and venture role selection. | Complete, independently reviewed product traces. Session-cache origins and unproven sponsor comparisons stay partial. |
| #95 | Preserved exhaustive visibility checking and withheld uncertain inventory answers for suspended paths and byte withdrawals. The new regression fails on the model base and passes on the candidate. | Independent review of the software change. |
| #135 | The public chain API joins the source through mounts, guards, bindings and tests. The three synthetic domains and ambiguity, missing source and mixed-SHA regressions passed. | The product sample has partial chains. Runtime-built URLs, shared route definitions and unavailable value provenance need further evidence. |
| #216 | Same-pin 120-case comparison, complete mutation sweeps and exact-call provenance regressions. | Both coverage targets remain open. The largest remaining gaps are unresolved calls and branch evidence. Independent source adjudication is pending. |
| #310 | Generated a SHA-bound map with eight workflows per persona, verified deterministic output across build modes and compared old and new snapshots. | Product evidence for complete role coverage and independent reviewer approval. |

## Reproduce

Use the approved bare mirror and private output paths in the capability instructions. Build the old and refreshed pins in the same graph directory. Build the refreshed pin in a second empty directory using `--full`, then compare each refreshed build's `stats.manifestDigest` and `stats.digest`. Run the following against each graph from the same StudioOS SHA to isolate changes made by model. Save raw files in the private output directory. [Capability instructions](VENTURE_CAPABILITIES.md)

```sh
node src/workflows/map/cli.ts capabilities fixtures/workflows/venture/studioos-selection.json \
  --graph "$PIN_GRAPH" --git-dir "$MIRROR" > "$OUTPUT/capabilities.json"
node src/workflows/map/cli.ts chains 0/1 120 --graph "$PIN_GRAPH" --git-dir "$MIRROR" \
  > "$OUTPUT/chains.json"
node src/workflows/map/cli.ts chained "$OUTPUT/chains.json"

node src/workflows/map/cli.ts sweep 0/2 --graph "$PIN_GRAPH" --git-dir "$MIRROR" > "$OUTPUT/rows-0.json"
node src/workflows/map/cli.ts sweep 1/2 --graph "$PIN_GRAPH" --git-dir "$MIRROR" > "$OUTPUT/rows-1.json"
node src/workflows/map/cli.ts swept "$OUTPUT/rows-0.json" "$OUTPUT/rows-1.json"
```

For the archived, labelled precision and recall run, build StudioOS `cac104bc9730cf2c80942a48e9d924b1fb06a669` with the candidate indexer. Then score the immutable fixtures with `node src/graph/score.ts --graph "$FROZEN_GRAPH" --inventory fixtures/graph/holdout` and repeat with `fixtures/graph/inventory`.

For the labelled authorization middleware and agent inventory, build StudioOS `920cb080b13989bc4eee25d7d8b5146d02b85971` and run `node src/graph/score-tools.ts --graph "$TOOLS_GRAPH" --labels fixtures/graph/tools/labels.json`.

All counts describe source evidence. A partially traced write or a missing assertion cannot decide whether a check runs in production. Keep raw endpoint lists, flow details and excerpts in the authorized workspace.

## Test evidence

The focused Node 24.24 run passed 356 tests across mirror, graph, workflow maps, capability mapping and code visibility, with zero skipped or cancelled. The final pending-import regression is included. Generated contract validation, fixture verification and typecheck passed after that change.

The full Node 22.24 `npm run check` run returned 4,252 passes, 32 failures and 35 skips out of 4,319 tests. It ran before the final pending-import regression, which was exercised in the focused run and followed by a fresh graph comparison. Model main had the same failure and skip names with 4,248 passes out of 4,315 tests on this host. The failing runner fixtures include a namespace backend startup failure. The full run is red and independent human review remains open.
