# StudioOS venture capability evidence

The venture inventory is a selection over the StudioOS graph, workflow trace and evidence chain. [The selection](../../fixtures/workflows/venture/studioos-selection.json) has eight workflows each for founders, investors, advisors and operating partners. It includes product reads, a draft proposal and recorded actions. A persona in the selection names a work area. It supplies no permission. Administrator and engineering identities do not qualify for the venture adapter.

The inventory extends the #27 tracer and its #216 value and test evidence. It consumes the #98 schema-impact report for binding-specific changes. It adds no product index, remote requests, migrations or product writes. Source status describes what the repository declares at the pin. Production availability remains unverified.

## Reproduce

From the repository root with Node 22.24 or newer, use an authorized local StudioOS mirror and a private output directory. Set `MIRROR`, `OUTPUT` and `GRAPHS` before running these commands. The reader runs with `--offline`. The output can contain private repository paths, so keep the raw output local.

```sh
PIN=26758be7c1f7303d26a01ad7bc4c48ad732028cf
BASE=9edbf2311340364da0ff9fbcd40169c7ba75a5d6
SELECT=fixtures/workflows/venture/studioos-selection.json

node src/graph/cli.ts build --git-dir "$MIRROR" --out "$GRAPHS" --offline --commit "$BASE"
BASE_GRAPH="$GRAPHS/generations/$(cat "$GRAPHS/CURRENT")/graph.db"
node src/graph/cli.ts build --git-dir "$MIRROR" --out "$GRAPHS" --offline --commit "$PIN"
PIN_GRAPH="$GRAPHS/generations/$(cat "$GRAPHS/CURRENT")/graph.db"
node src/workflows/map/cli.ts capabilities "$SELECT" --graph "$BASE_GRAPH" --git-dir "$MIRROR" > "$OUTPUT/base.json"
node src/workflows/map/cli.ts capabilities "$SELECT" --graph "$PIN_GRAPH" --git-dir "$MIRROR" > "$OUTPUT/pin.json"
node src/workflows/map/cli.ts schema "$BASE" "$PIN" --out "$GRAPHS" --git-dir "$MIRROR" --json > "$OUTPUT/schema.json"
node src/workflows/map/cli.ts capability-diff "$OUTPUT/base.json" "$OUTPUT/pin.json" --schema-report "$OUTPUT/schema.json"
```

The schema command can exit 3 with a valid report when the declared schema has a definite incompatibility. The capability diff validates the report digest and both graph and manifest pins before joining a finding to an exact mounted route. An unmatched finding stays counted in the schema report. In the synthetic example, renaming a column used by the evidence SELECT produces a draft review proposal with the migration and consumer ranges. A rename of an identically named table on an unrelated binding leaves the selected schema fingerprint alone. A proposal is data on standard output and is never published.

## Evidence contract

- `axal.venture-capabilities/1` binds a selection to a product repository, commit, graph and manifest digest. Each descriptor records HTTP intent, route, source-backed frontend and service links, guards, D1 statements, resolved bindings, migration definitions and test links. Its route, guard, data, effect, schema, test and contract fingerprints can be compared on the next pin.
- Every link cites a commit, blob, path and line/byte span. Missing source can leave a route known with its behavior unresolved. Different query strings on two branches with the same literal pathname still select one route. A throwing guard immediately before the request can bound a path segment to a fixed list. Each matching possibility is cited separately. A computed segment without such evidence stays open.
- The database answer needs a cited configuration binding. Source-backed test states distinguish a reference, a request, a response assertion and a refusal assertion. None records actual product test execution. Graph, schema and route gaps express unknowns about source.
- `policySources` cites the product's AI model eligibility and admission, mandate and matching, advisor authority and partner company binding symbols. A definition is a review dependency. Only a traced applicability edge can show that a policy stands in a particular route.
- The synthetic adapter binds the caller, tenant, project, grant, capability and current snapshot in an exact `axal.venture-evidence/1` request and reply. The trusted local host checks permission before and after the read. The fixture supplies observations linked to a read in that graph. A measured zero remains present. Absent, denied, unknown and error have separate representations.
- A partial chain, stale snapshot, unsupported route, unknown effect, write or external effect blocks a read. The synthetic envelopes supply evidence for goal and decision inputs. They define neither a StudioOS wire DTO nor the planner's full GoalSnapshot or DecisionPacket. Product serving remains a separate decision.

The original #27 synthetic Research Ask, review handoff and sponsor-scoped proposal fixtures remain the executable baseline. The tests cover routed reads, schema consistency, role and tenant refusal, exact wire versions, replay and permission change. The refreshed graph uses `extract/15`. To roll back, regenerate the graph with the extractor in the previous model revision and rebuild its capability snapshot. [Pin refresh and coverage](REPOSITORY_INTELLIGENCE.md)
