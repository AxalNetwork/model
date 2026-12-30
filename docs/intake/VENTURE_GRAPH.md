# Temporal venture knowledge

The S02 research port exposes `venture.VentureGraph` from [src/research/index.ts](../../src/research/index.ts). Its public [schema and query shapes](../../src/research/venture/contract.ts) are versioned as `axal.venture-knowledge/1`. The current implementation is an in-memory graph of synthetic evidence. It requires no database migration and cannot import real research, search a hosted service or modify StudioOS.

## Identity and evidence

- An entity has a stable ID, legal or operational kind, project scope and source. Companies, managers, funds, vehicles, programmes, markets, advisors and partners are distinct kinds. A dated relationship connects them to each other. Every returned fact, identity, alias and relationship has its own source key, revision, content digest and locator. The graph holds references and normalized observations, with no imported document bodies.
- A reviewed key belongs to a registry and entity kind. Its source and independent review reference both need current rights. An exact match can use a reviewed registry key across a rename. Simultaneous key claims for different entities return a conflict. An alias is a dated observation. A candidate is a disposable ranked suggestion. Neither can create a reviewed key or merge entities.
- Fund and vehicle observations retain their original subjects. A management relationship does not lend a manager's mandate to a fund or let one vehicle inherit facts about a sibling. This mirrors a distinction in the product's source provenance at the issue's StudioOS pin. [StudioOS mandate reader](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/researchFundMandate.ts#L405-L443)
- A query provides `effectiveAt` and `knownAt`. Times are UTC milliseconds. Effective ranges include their first instant and exclude their last. A known start with an empty end is open-ended. A missing start means the period is unknown. A historical query omits observations and identity reviews made after its knowledge cutoff. Permissions always use the current clock.
- Evidence narrows by entity, metric, effective period, knowledge cutoff and current rights. Actual, estimated, planned and explicitly disputed observations remain distinct. Overlapping actual amounts in the same currency or competing dates can conflict. Different currencies or vocabulary systems are incomparable. Multiple reported markets can coexist, so different geographical terms alone do not prove a contradiction. An unknown amount, unstated currency or unknown period stays uncertain. A visible entity with no eligible evidence has an unknown fact; an unavailable entity reveals no metadata.

## Permissions and withdrawal

The trusted host supplies the authenticated research reader and the current intake ledger. It resolves that reader outside the query. The graph requires the matching project, purpose, research lane and revision-specific intake decisions for storage, indexing and retrieval. A purpose or identity-review decision supplies no authority for another use. The synthetic review record is a fixture-level representation. The eventual ingest adapter must validate real approvals through the signed intake workflow and verify that the exact source digest belongs to the reviewed revision.

Reads form a permitted projection before scoring and recheck the same projection immediately before return. If relevant evidence or the reader changes, the response is unavailable. A withdrawal in another project need not change an otherwise identical permitted result. Older or forked ledgers fail closed. An intake withdrawal removes dependent keys, aliases, facts and relationships from this in-memory graph. Removing an entity source also removes dependent records, even when those records cite another source. Restoration rereads the live ledger before returning anything. The live ledger and its authority must be stored outside graph backups.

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

## Future authorized population

Use the approved intake register and current manifest after the rights and reviewer decisions in [#3](https://github.com/AxalNetwork/model/issues/3) and [#94](https://github.com/AxalNetwork/model/issues/94). Start with an approved local export outside Git, validate the extraction and manifest, and join only reviewed entities and source revisions. Keep original identifiers and document contents in governed local storage. A private projector can emit scoped normalized observations with source and span locators and exact version/digest checks. Unknown currency, geography and time stay unknown. Keep possible matches in a review queue and preserve the original source identities and relationship dates. Publish only authorized aggregate counts and protocol receipts.

Potential research inputs, by title only, are *Investor Entity Resolution and Freshness Contract* and *When an Investor Record Is Ready for Founder Matching*. Obtain explicit source, purpose and retention decisions before any import. Use independent review, a controlled historical replay and a withdrawal drill before enabling a persistent graph. Rollback for the current prototype is to discard the synthetic projection; the intake revocation ledger remains authoritative.
