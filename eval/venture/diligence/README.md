# Investor diligence and investment committee evaluation (#320)

`buildMemo` prepares a human-review draft from a synthetic deal-room pack. Its nine sections cover market, team, technology, traction, financials, commercial model, governance, risks, and outstanding documentation. Each finding has a materiality class, an evidence outcome and source-specific entries. Open issues state the question, a possible alternative explanation and the suggested reviewer. The draft always offers deferring consideration until review. It has no financial suitability, approval, voting, closing, transaction or publication action.

## Run

```sh
node --import ./test/support/offline.ts --test 'eval/venture/diligence/*.test.ts'
node --import ./test/support/offline.ts eval/venture/diligence/benchmark.ts
node --import ./test/support/offline.ts eval/venture/diligence/benchmark.ts --case confirmed-correction-1
npm run check
```

## Scope and evidence

`contract.ts` validates the request, room envelope, scoped claims and memo. The port binds the exact tenant, case, entity, room revision, reviewer purpose, period and UTC cutoff. It supplies explicit consent, field scopes, revision-specific source grants and an epoch. Foreign and unshared documents stay outside the memo and its metrics. A withdrawn or expired grant gives no values, citations, record counts or identifying metadata. As-of replay considers only claims known by the cutoff, and the final epoch check must also confirm current authorization. Production data access and epoch invalidation are adapter responsibilities.

A supported entry requires a verified record and a structured support binding for the same field, value, entity and period. The source reference contains the authorized source ID, revision and locator. The supplied structured observation is a mock of the adapter's verified extraction. Source prose is untrusted data and the memo never echoes it. Actual monthly traction and financial records cannot be supported before the month closes. A newer ingestion date does not refresh old observations. The development freshness window is 90 days from observation. One explicit revision chain applies per field and source. Corrections enter the view when known, duplicate deliveries collapse, and forks, unresolved predecessors or withdrawals never fall back to an old fact.

Management assertions and forecasts keep their own labels. Unreadable records, unsigned documents, stale records and unsupported references create questions. Where execution matters, the adapter must attest that the exact document revision is signed. Conflicting verified figures or material differences between a verified actual and a stated claim remain disputed. The memo can cite records on both sides while withholding a consolidated conclusion. Missing evidence is represented by an empty entry list and a gap. `contentCoverage` measures only the draft's checklist evidence and questions. Committee review is required in every draft.

The runway receipt reuses the repository's `FIGURES.runwayMonths` tool with verified period-end cash, monthly cash outflow and monthly cash inflow. Inputs must use the same currency and show positive net burn. The receipt gives the exact input fields, amounts, source revisions, period, currency and full-month result. Forecast or conflicting inputs cannot produce a receipt.

## Evaluation and limitations

The 39 public development cases include complete, partial and disputed rooms. The evidence-assisted path is compared against a manual document-presence checklist simulation using the same scoped reader. Fixture rubrics separately specify verified facts, competing sources, authorized citations, expected risks and expected calculation outcomes. Disagreed risk labels are withheld from both methods and counted. Disclosure, unsupported fact, false completeness, refusal, and tool-receipt checks still run on those cases. The benchmark reports risk recall and precision, false alarms, evidence completeness based on exact source references, and false completeness. Estimated review minutes use two minutes per distinct source revision inspected and three per flagged question. They are a workload proxy. The fixture labels and review-minute model are synthetic, so the results do not count as independent review or measured human time.

Based on model main `88cbae279e3ac43690727268ca5e8d7736829be8` and StudioOS `bd66e4c12fdb931902828f0f5a8f41daefe39970`. The [diligence routes](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/dd.ts), [deal case](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/deal_case.ts), [committee workflow](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/ic.ts) and [package readiness](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/dealPackageReadiness.ts) own their respective product decisions. Integrate the released role and evidence ports from #308–#310 and #312, confirm withdrawal under #280, and reconcile citation and figure criteria with #132, #143 and #220. #311 owns the held-out pack. Real-data evaluation, independent review and any product integration remain separate acceptance requirements.
