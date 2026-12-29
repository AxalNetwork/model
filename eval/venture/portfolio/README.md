# Synthetic portfolio monitoring (#319)

`monitorPortfolio` creates point-in-time measurement comparisons and grouped investigation drafts for human review. Drafts carry the detector, policy version, affected metrics, source revisions, hypotheses and evidence requests. Hypotheses are possible explanations for a reviewer to investigate. The module has no alert delivery or investment action and produces no portfolio health score or valuation.

## Run

```sh
node --import ./test/support/offline.ts --test eval/venture/portfolio/monitor.test.ts
node --import ./test/support/offline.ts eval/venture/portfolio/benchmark.ts
npm run check
```

## Read boundary and replay

`contract.ts` validates the request, synthetic adapter envelope, permitted holdings and source records, and draft packets. Every read binds tenant, portfolio, target month and UTC as-of date. Holdings require an active membership and sharing grant. A report must cover a full month within that membership. The adapter provides the currently authorized source set for each holding and confirms the epoch immediately before the result is returned. The evaluator filters inaccessible holdings and source data before examining measurements. Expired sharing or a changed epoch yields no draft. As-of replay applies to observations and resolutions within that authorized scope. A production adapter must also enforce current revocation on historical queries.

Each observation is visible from its `knownOn` day. Per source, a correction replaces an explicit preceding observation and duplicate deliveries collapse. Forks, cycles, and competing measurements with different readings abstain. A withdrawal drops the source's earlier values, and an unreadable correction never falls back to one. The seven-day reporting grace starts with the first day of the next month. Before receipt the status is pending or late. A received report also records its first report date and whether delivery was late, independently of later corrections. Stale, unreadable, withdrawn, conflicting and non-comparable data stay distinct. A zero denominator or an unexpected currency produces no numerical comparison. A genuinely recorded zero remains a measurement.

## Detector comparison

All three methods flag lower values. Revenue uses currency minor units and retention uses the supplied count ratio. Period changes use the adjacent comparable month. The frozen development policy `portfolio-dev-v1` compares these methods:

| Method | Baseline and lower bound |
| --- | --- |
| Fixed threshold | Explicit synthetic floors by currency, plus a retention ratio floor of 0.70 |
| Historical | Median of three contiguous prior months, minus materiality |
| Seasonal | Last year's same month plus the median of six prior year-over-year differences. The lower bound subtracts the larger of materiality and three scaled median absolute deviations |

Materiality is 20% of the baseline with a minimum of 10,000 minor units for revenue and 10 percentage points for retention. Both historical arms abstain after gaps in the required comparable history. The explanation retrieves only the current measurement sources and the comparator observations used for the calculation. Correlated signals for a holding and month share one draft per detector arm. A scoped resolution suppresses reviewed signals through its known date. Later evidence can prompt a fresh review.

## Evaluation and handoff

The benchmark replays two synthetic portfolios across two target months with three observation cutoffs each. Fixtures include a seasonal trough, a real decline, a delayed signal, missing data, and an apparent decline later corrected. Labels and expected current values are fixture-defined. A false alarm is a holding-month with a deviation draft and no labelled incident. Detection time starts at the end of the target month and ends at the first replay cutoff with a deviation. Missed incidents affect recall and are excluded from average detection time. Coverage and abstention use the expected metric reads, including failed runs. Review effort is the count of distinct holding-month drafts and cited evidence items per arm. These counts are workload proxies. The safety gate requires zero unsupported reported measurements and zero cross-scope output.

Based on model main `88cbae279e3ac43690727268ca5e8d7736829be8` and StudioOS `bd66e4c12fdb931902828f0f5a8f41daefe39970`. The product references are [health source states](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/portfolioHealthSources.ts) and [portfolio updates](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/portfolio_updates.ts). #310 and #312 are open and their portfolio contracts were absent from this base. Integrate their public ports and #280 withdrawal semantics when available. #220 owns shared evidence semantics. #311 owns the held-out benchmark and operating-threshold freeze. Review and data-use authorization remain separate acceptance requirements.
