# Venture financial scenarios, #322

Offline decision support on the existing `eval/finance` source register,
semantic resolver, checked-answer path and exact arithmetic. Import
`evaluateScenario`, `extractionPrompt` and `explanationPrompt` from `index.ts`.
Every output requires human review, grants no effects and remains ineligible
for qualification.

## Backlog reconciliation

#143's direct/extraction baseline and #220's semantic sentence checks were
already implemented by merged #207/#230. Merged #251 added registered-table
finance. This change reuses those implementations. The targeted regression
command includes their extraction and semantic suites. The existing public
baseline has 42 questions and nine variants, across three specialties, and the
semantic pack has 136 authored controls. The original 199 table cases remain
in the digest-pinned legacy archive documented by `eval/finance/README.md`.
Current table labels add two hand-calculated bridge controls, for 201 cases.
The specialist mappings stay under the existing inference gates.

Draft #346 supplies the whole-share/residual foundation for #270. Its proposed
settlement convention remains unapproved. This layer adds monthly bridges,
source-authority ordering, explicit budget allocation, presentation residuals
and bounded scenario interpretation. The four issues stay open for independent
convention/label review, real evidence and approved adapter integration.

## JSON contract and model boundary

`contract.ts` defines a closed request with these required fields.

| Field | Meaning |
| --- | --- |
| `kind` | cash-plan, cash-history or portfolio |
| `task` | Existing FinanceTask, including exact entity, formula, currency, as-of, period, step and age limit |
| `now` | Caller-pinned UTC replay clock |
| `owner`, `policy` | Explicit human owner and draft-only/deny policy |
| `factors` | Explicit downside/base/upside income, cost, funding and mark basis-point factors, plus exact-key asset overrides |
| `budget` | Owner-assumption total/currency/period and basis-point weights, or null when unavailable |

Tables use the existing FinanceTable schema with source id/revision, digest,
rights, authority, entity, period, currency, scale, unit and financial state.
The source register is trusted. Production evidence must come from the approved
rights/source-semantic adapters. A matching digest supplies integrity, with
identity/currentness still dependent on those adapters and independent review.
All committed inputs here are public invented fixtures.

A candidate receives `financePrompt(..., 'extract', ...)` through
`extractionPrompt`. It returns the existing closed FinanceAnswer form with
cited row locators and `results: null`. Any candidate-calculated result is
withheld. `checkAnswer` validates the exact entity/role/state/time/unit/revision
and selected rows against every supplied table. `resolve` then provides the
source receipt and exact picked inputs. The scenario tool calculates all
numbers. Denial, missing sources, abstention, malformed extraction, source
conflicts and unsupported formulas retain explicit withholding codes.

`explanationPrompt` accepts an unchanged, digest-bound financial receipt for a
language model to explain. Its instructions preserve source state, uncertainty,
withheld inputs, human approval and the absence of borrowing/investment
authority. Narrative remains an advisory draft. It cannot replace calculated
fields. This implementation supplies prompt/receipt seams and scripted mocks.
Hosted inference and actual models were outside this evaluation.

## Cash, commitments and periods

Actual bridges use actual opening bank cash and complete monthly operating
income, costs and funding receipts. They reconcile to the recorded closing
balance. Forecast bridges use actual opening cash and explicitly planned flows.
Every monthly role requires a value, including a recorded zero. An absent row
remains missing. Signed commitments cannot fill a received-cash role. Cash
receipts, valuation marks and commitments remain distinct measures and states.

Each bridge conserves opening + income + funding − costs = closing. Monthly
category totals reconcile within their own periods. Actual history's base is
labeled `derived-history`; downside/upside stress is `counterfactual`. A plan
is `forecast`. The signed closing balance preserves deficits. `fundingGap`
shows the amount needed to reach zero and `availableCash` is separately floored
at zero. A deficit supplies no credit facility or borrowing permission. Intraday
liquidity and financing instruments require separate specifications.

Runway is available cash divided by that month's positive operating net burn.
Funding receipts stay outside operating burn. A non-burning month has null
runway. The ratio assumes that month's burn continues. It is not a guaranteed
survival horizon. Historical source cash and future flows never silently swap.
Cash bridges support at most 36 whole calendar months. Existing IRR formulas
continue to accept years or quarters, with monthly annualization refused.

## Budget, portfolio and precision

Budgets are explicitly owner assumptions with matching currency and period.
Weights sum to 10,000 basis points. The proposed largest-remainder convention
allocates integer minor units with an id tie-break, conserving the entire
budget. The output shows each allocation, exact residual and cost above the
owner ceiling. Null budget remains unavailable. This convention still needs
independent financial review.

Portfolio scenarios reuse the registered concentration inputs. Exact-key asset
shocks and a global mark factor produce hypothetical valuations, total value,
largest share, HHI and limit counts. Marks remain estimates. Projected carrying
value cannot become cash received. Unknown assets are withheld. A zero total
cannot support concentration ratios and retains an explicit withheld scenario.
No MOIC, exit date, FX rate, leverage or return probability is inferred.

Base factors preserve input values. Downside/upside factors must have their
declared direction and are bounded at 0–20,000 basis points. The factors are
owner assumptions. Cash-history stresses remain counterfactual. Unknown values
stay unavailable. Currency mismatch is withheld, with no automatic FX.
Monetary source values must resolve to whole cents after the registered scale.
Exact fractions retain sub-cent scenario results and division remainders.
Large accepted integers use BigInt-backed arithmetic. Unsupported precision,
units, dates and overflowing/nonfinite input forms receive stable refusals.

The cap-table receipt additionally records the difference between summed
rounded percentage displays and 100. Exact issued ownership still sums to one.
This preserves the #270 separation of ideal interests, whole allocations,
requested/represented consideration, and unapproved settlement residuals.

## Source authority and versioning

Formula version 4 applies registered source authority before observation
recency within admissible facts, then selects the newest observation in the
highest-authority tier. Explicit supersession, rights withdrawal, equality
conflicts and complete period coverage retain their checks. A stronger source
in another currency produces withholding. A weaker newer number cannot win by
date alone. The older-stronger/newer-weaker currency regression now asserts this
policy. Real authority metadata remains an integration and review requirement.

Packets bind request, tables, candidate, configuration and source result digests.
They record a replay timestamp, source basis, exact inputs, per-scenario status,
exact fraction receipts, gaps and independent-review requirements. The overall
report records a separate wall evaluation timestamp. Fictional fixture clocks
are explicit. An unexecuted or withheld calculation supplies no numeric result.
Partial scenario failures stay visible. A receipt digest detects changes and
supplies no independent approval.

## StudioOS contract inspection

The following source inspection used StudioOS pin
`bd66e4c12fdb931902828f0f5a8f41daefe39970`. Runtime parity is unmeasured.
Product services remain the source of truth for their approved use.

| Pinned product service | Observed contract | Model evaluation treatment |
| --- | --- | --- |
| roundMath.ts | Distinct wired/signed/soft statuses, with committed = wired + signed; monetary pro-rata entitlements | Separate signed terms and booked funding; hypothetical whole-share settlement has its own version |
| safeConversion.ts | Pre/post-money instruments, discounts and notes; half-even whole-share rounding | Narrow cap-only post-money fixture convention with floor allocation and exact residual; unsupported terms are refused |
| portfolioValuation.ts | Fund/position-scoped marks, missing/conflicted/negative marks unavailable, integer minor-unit carrying values | Exact entity/date/state selection, missing marks withheld, hypothetical sensitivity with full source receipt |
| fund_simulator.ts | Reserve/waterfall projections with explicit product defaults and planned exit assumptions | Monthly cash/budget scenarios require explicit factors and retain unavailable inputs |

These contracts cover different questions and rounding conventions. A future
adapter must receive an independently reviewed convention and source contract.
Suggested handoff is a reviewed fixture-parity study of matching deal types and
rounding cases. This work opens no product issue and changes no product service.
[Round math](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/roundMath.ts),
[SAFE conversion](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/safeConversion.ts),
[portfolio valuation](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/portfolioValuation.ts),
[fund simulator](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/fund_simulator.ts).

## Development evidence and independent review

The 36 authored controls span cash history, cash plans and portfolio sensitivity,
with baseline, wrong entity/currency, missing input, withdrawal, contradiction,
late correction, precision, duplicate row, state mismatch, stress assumptions
and explicit-zero/missing cases. They are public development data. A scripted
registry reader supplies locators. The separate integer oracle checks source
support, every monthly identity, money, budget weights/residual, portfolio
ratios/counts, state labels and refusals. Negative controls detect fabricated
money, period duplication, wrong budget distribution and false actual labels.
An expected safe withholding can pass. Critical numeric errors have zero
allowed tolerance. These checks confer no model or production qualification.

Property controls cover 500 whole-share cases in the foundation, 500 budget
allocations and 1,200 signed cash bridges, conservation, monotonic income,
input permutation, stable ties, zero denominators and exact large integers.
The label archive and existing extraction/source-semantic regressions remain
in the targeted command.

```sh
node --import ./test/support/offline.ts --test eval/venture/scenario/scenario.test.ts eval/finance/test/*.test.ts eval/specialty/test/extraction.test.ts eval/specialty/test/verified.test.ts
npm run typecheck
npm run validate
npm run check
```

Regenerate the authored report with an explicitly recorded UTC evaluation time.

```sh
node --input-type=module -e "import {compare} from './eval/venture/scenario/evaluate.ts'; import {writeFileSync} from 'node:fs'; writeFileSync('eval/venture/scenario/development-report.json', JSON.stringify(compare(process.argv[1]), null, 2)+'\n')" '<evaluation-time-in-UTC>'
```

An independent financial-domain reviewer must recompute every case and inspect
source completeness/authority, cash and commitment distinctions, currency/scale,
budget horizon, residual treatments, annualization and all scenario labels.
At least 30 reviewed cases remain an acceptance gate. Expert-reviewed cases in
this implementation are **zero**. Independent review is `not_run`; real outcomes
are `not_measured`; model calls are zero. Same-author or same-account checks
supply author evidence. Approved source/rights adapters (#269/#309/#310/#311/#312),
independent keeper cases, convention approval and real measurements remain open.
Keep #322/#270/#220/#143 open until their acceptance gates are genuinely met.

## Recorded validation and backlog replay

Node 22.24.0 with existing locked `npm ci` dependencies. Targeted finance,
scenario, extraction and semantic suites passed **119/119**, zero failures or
skips. Type checking and validation passed. Validation compiled 15 schemas and
scanned 1,700 files with zero problems. Full `npm run check` recorded **3,752
tests, 3,698 passed, two failed, 52 skipped and zero cancelled**, exiting 1.
Both failures reproduce on unchanged main on this host, in intake private-place
and mirror artifact-sync checks. Mirror requires Linux `/proc`; this run used
macOS. Assertions and skip rules were preserved.

The 36-case report passed all authored controls, including appropriate
withholding, with zero critical numeric errors. An additional replay of the
existing careless registry script over all 201 table cases produced 54 correct
answers out of 90 answerable cases, 111/111 safe stops on unanswerable cases,
and 0/201 critical errors. The other 36 answerable cases were withheld. This
measures a scripted driver and conservative validation. Model performance and
real review cost remain unmeasured. The direct baseline system/schema pins
match their existing constants, and all three specialty profiles remain null.

Four additional isolated-copy defects were detected by targeted assertions,
4/4: omission of funding from the cash identity, recency overriding source
authority, acceptance of sub-cent source precision and treating signed funding
as received cash. The implementation worktree stayed intact.
