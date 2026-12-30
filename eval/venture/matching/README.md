# Constrained investor matching evaluation (#317)

This evaluation consumes synthetic served pages or an explicit shortlist through `MatchingPort`. It compares fit to a stated mandate on the requested date. It makes no claim about available capital, likelihood of acceptance, or likelihood of funding. A fund announcement, future plan, estimate, or lifetime cheque never supplies a hard eligibility fact.

## Run

```sh
node --import ./test/support/offline.ts --test eval/venture/matching/match.test.ts
node --import ./test/support/offline.ts eval/venture/matching/benchmark.ts
npm run check
```

## Adapter and decision policy

`contract.ts` is a local synthetic adapter contract. #310 and #312 are open and their matching ports were absent from the model base `88cbae279e3ac43690727268ca5e8d7736829be8`. When those land, adapt their public read contracts behind `MatchingPort` and exercise the same cases. No shared or generated contract changes are needed for this fixture. The product reference is StudioOS `bd66e4c12fdb931902828f0f5a8f41daefe39970`. The [mandate query](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/researchFundMandate.ts) distinguishes geography terms and cheque currency. The [ranking scope](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/matchRankScope.ts) limits candidates to a served page or a shortlist of up to 25, with up to 10 results.

- Validate the request, response version, tenant, venture, scope revision and exact shortlist before evaluating rows. A page may contain only candidates in the adapter's served ID set. A shortlist with an inaccessible, missing or withdrawn candidate returns a single refusal. Recheck the epoch before scoring so a changed permission, evidence grant or scope can invalidate the read. The fixture mock implements this contract. Real authentication and epoch invalidation are adapter responsibilities in #310 and #312.
- Include actual, purpose-authorized mandate observations visible at `asOf`. Both observation time and effective interval matter. Effective intervals are half-open. The synthetic freshness policy is an inclusive 90-day age on `observedAt`. Currency must match exactly, with no conversion. Only verified initial cheque ranges can be compared. Geography is an explicit country or region code, with no inferred regional membership. A verified exclusion blocks eligibility. Missing, stale, non-comparable and conflicting evidence causes abstention unless another hard condition already excludes the match.
- Keep mandate, stage, industry, geography, cheque and required conditions as separate judgments with authorized source IDs and revisions. Compare contradictory statements on the decision they imply for this request. History that has ended cannot overrule the current interval. Positive observations assert mandate fit only. There is no current-capital field in the output.
- Treat the adapter's reviewed vehicle and manager IDs as separate keys. Collapse aliases of the same vehicle, preserve distinct vehicles and abstain on ID collisions. A slate exposes at most one vehicle per manager. Candidate names, private contacts, demographic traits, and unrelated attributes are absent from scoring. The public fixtures are entirely invented.

## Ranking experiments and metrics

`Scorer` receives frozen lexical overlap, concept overlap and primary preference match features. Scores order only hard-eligible candidates. Ties use route ID. The hard-policy baseline scores all eligible candidates equally. Lexical uses exact term overlap. Semantic relevance uses a small fixed concept map. The weighted rules prioritize the first disclosed preference. Fixed linear LTR uses preselected weights emphasizing concept coverage, then lexical fit, then a primary-term match. It is an offline comparison with graded fixture labels. It does not fit weights or learn from clicks. Ranking details include feature values and the current source references supporting each preference match.

The benchmark reports by explicit geography, stage, cheque amount and currency, and as-of date. Recall@k counts distinct eligible vehicles, including any omitted by the one-manager cap. nDCG@k uses graded relevance and an ideal slate under the same manager cap. False eligibility counts hard-eligible decisions that the fixture grades otherwise. False ranked counts such exposures separately. Abstention and coverage include authorized labels with missing output. Exposure is a count by allowed synthetic segment, with Herfindahl concentration by segment and manager. An undefined denominator is `null`. The fixture safety gate requires zero false eligibility, false ranked entries and out-of-scope identities. Counterfactual tests change record order and unrelated metadata while holding authorized facts fixed.

The report is development evidence. #311 owns sealed evaluation and non-safety threshold freezing. #143, #215 and #220 remain upstream work on specialist grading, retrieval ranking and evidence semantics. The concept map and three invented strata do not establish production ranking quality or rights to use real records. Independent review and live adapter acceptance remain open. Research context by title: *Investor Entity Resolution and Freshness Contract* and *When an Investor Record Is Ready for Founder Matching*.
