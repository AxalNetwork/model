# Temporal venture knowledge

The S02 research port exposes `venture.VentureGraph` from [src/research/index.ts](../../src/research/index.ts). Its public [schema and query shapes](../../src/research/venture/contract.ts) are versioned as `axal.venture-knowledge/1`. The current implementation is an in-memory graph of synthetic evidence. It requires no database migration and cannot import real research, search a hosted service or modify StudioOS.

## Identity and evidence

- An entity has a stable ID, legal or operational kind, project scope and source. Companies, founders, investors, managers, funds, vehicles, programmes, markets, advisors, partners, operating partners, mandates, financing events, milestones and services are distinct kinds. A dated relationship connects them to each other. Every returned fact, identity, alias and relationship has its own source key, revision, content digest and locator. The graph holds references and normalized observations, with no imported document bodies.
- A reviewed key belongs to a registry and entity kind. Its source and independent review reference both need current rights. An exact match can use a reviewed registry key across a rename. Simultaneous key claims for different entities return a conflict. An alias is a dated observation. Founder names in the fixtures are invented role labels. A candidate is a disposable ranked suggestion. Neither can create a reviewed key or merge entities.
- Fund and vehicle observations retain their original subjects. A management relationship does not lend a manager's mandate to a fund or let one vehicle inherit facts about a sibling. This mirrors a distinction in the product's source provenance at the issue's StudioOS pin. [StudioOS mandate reader](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/researchFundMandate.ts#L405-L443)
- A query provides `effectiveAt` and `knownAt`. Times are UTC milliseconds. Effective ranges include their first instant and exclude their last. A known start with an empty end is open-ended. A missing start means the period is unknown. A historical query omits observations and identity reviews made after its knowledge cutoff. Permissions always use the current clock.
- Evidence narrows by entity, metric, effective period, knowledge cutoff and current rights. Actual, estimated, planned and explicitly disputed observations remain distinct. Overlapping actual amounts in the same currency or competing dates can conflict. Different currencies or vocabulary systems are incomparable. Multiple reported markets can coexist, so different geographical terms alone do not prove a contradiction. An unknown amount, unstated currency or unknown period stays uncertain. A visible entity with no eligible evidence has an unknown fact; an unavailable entity reveals no metadata.

## Read ports and session handoff

The new ports add to the existing `axal.venture-knowledge/1` interface and accept the same project, purpose, effective cutoff and knowledge cutoff. Keep those query fields with any exported evidence.

| Port | Result | Session handoff |
| --- | --- | --- |
| `snapshot({ entity, ...when })` | Readable aliases, observations grouped by metric, and dated relationships in both directions. Each row carries its own source revision and locator. Unknown and disputed evidence stays visible when permitted. | Session 10 can key local lineage on the source key, revision and digest on each observation. Recheck the live withdrawal checkpoint before reusing a saved view. |
| `evidence({ entity, metric, ...when })` | Field-level observations for the requested period. Financing amounts carry explicit currency and minor units when known. Calendar disagreements remain linked to both sources. | Session 27 can traverse `raised-in` and `financed-by` to identify a financing event, then read the event's figures. Its checks must resolve timing and currency before calculating with them. |
| `discover({ kind, mandate, limit, ...when })` | Visible entities of one kind and evidenced, currently applicable mandates. Stage, market and ticket criteria must all come from the same named mandate linked to that entity. | Session 28 can use discovery for eligible groups and then use the explanation port before making a recommendation. Term filters must include the recorded vocabulary. An empty result means the criteria were unproven in this view. |
| `explain({ from, to, relations, maxHops, limit, ...when })` | Direct observations and up to two hops, each with a recorded presence and its own evidence. Each hop records its traversal direction and preserves the original edge orientation. | All consumers can use the individual edges as citations. A two-hop path describes a connection, without asserting a direct legal or operational relationship. |

Pass a null mandate to browse visible entities without mandate screening. A screened search requires at least one criterion; a ticket condition has a stated currency and at least one inclusive minor-unit bound. Discovery returns up to 30 entities. Explanations return up to 20 direct relationships and 20 paths. Their `more` flags reflect the caller's permitted projection. Direct explanations distinguish an explicit absence, a conflict, and an uncertain assertion. Only recorded presences can form a path. A financing event, milestone, or service stays attached to its own evidence.

The graph indexes exact keys, alias blocks, scoped kinds, facts by subject and directional adjacency. It rebuilds those indexes after a withdrawal prunes evidence. It takes two live authorized projections around asynchronous ranking so a mid-query change to relevant evidence withholds the answer.

## Permissions and withdrawal

The trusted host supplies the authenticated research reader and the current intake ledger. It resolves that reader outside the query. The graph requires the matching project, purpose, research lane and revision-specific intake decisions for storage, indexing and retrieval. A purpose or identity-review decision supplies no authority for another use. The synthetic review record is a fixture-level representation. The eventual ingest adapter must validate real approvals through the signed intake workflow and verify that the exact source digest belongs to the reviewed revision.

Reads form a permitted projection before scoring and recheck the same projection immediately before return. If relevant evidence or the reader changes, the response is unavailable. A withdrawal in another project need not change an otherwise identical permitted result. Older or forked ledgers fail closed. An intake withdrawal removes dependent keys, aliases, facts and relationships from this in-memory graph. Removing an entity source also removes dependent records, even when those records cite another source. For restoration, supply the optional `VentureAuthority.withdrawalHead` from the trusted current authority outside the seed. A stale restored ledger then fails on its first read, before any projection is returned. Keep the live ledger and its authoritative head outside graph backups. The legacy authority shape remains available for ephemeral callers.

The graph has no persisted candidate or answer cache. Suggestions already exported by a caller, discarded process memory, private backups, and other stores are outside this deletion proof. Owners should reconcile these copies through the [#280 withdrawal rehearsal](https://github.com/AxalNetwork/model/issues/280). The graph uses the existing intake ledger to block copies when a withdrawal names their content digest.

## Synthetic comparison

```sh
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts src/research/venture/demo.ts
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test src/research/venture/graph.test.ts
```

All fuzzy and vector comparisons are restricted to permitted, date-valid aliases of the requested kind with an exact domain or location block. Spelling uses the existing local trigram embedder. The semantic proxy compares four hand-authored concept features for operations, capital, growth and advisory. The vectors simulate a ranking interface and provide no evidence about learned embeddings.

The same 11 author-labelled cases include eight positive entities and three controls. Precision counts the top eligible suggestion only when there is no near tie. Recall counts unanswered positives as misses. The historical-alias case checks for stale citations.

| Arm | Correct first choices | Incorrect first choices | Recall | Ambiguous |
| --- | ---: | ---: | ---: | ---: |
| Reviewed exact key | 4 | 0 | 4/8 | 1 |
| Fuzzy name | 5 | 1 | 5/8 | 2 |
| Synthetic semantic proxy | 8 | 1 | 8/8 | 1 |

All three arms returned zero stale citations and performed zero merges. Both soft arms suggested a visible homonym on a negative control. The fixtures are author evidence and the comparison cannot approve automatic links, production retrieval or real model use.

## Expanded synthetic replay

```sh
node --import ./test/support/offline.ts src/research/venture/benchmark.ts 64
node --import ./test/support/offline.ts --test src/research/venture/*.test.ts
```

The scaled graph holds 408 entities and 344 links, including 64 fund and vehicle cohorts. A separate 18-case, author-labelled replay includes eight fund homonym pairs, matching vehicles, a renamed operating partner, and an unrelated control. Precision is measured on resolved first choices. Recall counts ties and abstentions on positives as misses.

| Arm | Precision | Recall | Ambiguous | Stale outputs |
| --- | ---: | ---: | ---: | ---: |
| Reviewed exact key | 17/17 | 17/17 | 0 | 0 |
| Blocked fuzzy spelling | 9/9 | 9/17 | 8 | 0 |
| Hand-authored semantic proxy | 17/17 | 17/17 | 0 | 0 |

The audit re-resolved both reviewed keys after scoring each homonym pair and found zero incorrect merges across eight pairs. The withdrawn key returned zero results. These labelled samples exercise the protocol, including the cost of leaving homonyms unresolved.

| Query | p50 ms | p95 ms |
| --- | ---: | ---: |
| Reviewed exact key | 0.850 | 1.376 |
| Blocked fuzzy spelling | 1.078 | 1.883 |
| Historical snapshot | 0.985 | 1.531 |
| Relationship explanation | 1.712 | 5.982 |
| Mandate discovery | 4.399 | 5.399 |

Measurements are from one warmed in-memory run on Node 22.24.0, with 24 queries per port and both authority reads included. They are local synthetic timings. Learned embeddings, production authorization bindings, and real source and backup deletion evidence require separate review.

## Future authorized population

Use the approved intake register and current manifest after the rights and reviewer decisions in [#3](https://github.com/AxalNetwork/model/issues/3) and [#94](https://github.com/AxalNetwork/model/issues/94). Start with an approved local export outside Git, validate the extraction and manifest, and join only reviewed entities and source revisions. Keep original identifiers and document contents in governed local storage. A private projector can emit scoped normalized observations with source and span locators and exact version/digest checks. Unknown currency, geography and time stay unknown. Keep possible matches in a review queue and preserve the original source identities and relationship dates. Publish only authorized aggregate counts and protocol receipts.

Potential research inputs, by title only, are *Investor Entity Resolution and Freshness Contract* and *When an Investor Record Is Ready for Founder Matching*. Obtain explicit source, purpose and retention decisions before any import. Use independent review, a controlled historical replay and a withdrawal drill before enabling a persistent graph. Rollback for the current prototype is to discard the synthetic projection; the intake revocation ledger remains authoritative.
