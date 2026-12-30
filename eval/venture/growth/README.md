# Founder growth intelligence, #315

Offline decision-support prototype in `eval/venture/growth/`. Import from
`index.ts`. `plan(unknown, retrieval?)` validates a closed brief, returns a
versioned strategy draft or hold, and performs at most one bounded retrieval
lookup. Root scripts discover the adjacent regression tests.

## Output and authority

Packets contain audience and positioning hypotheses, a proposed distribution
channel, comparable alternatives, dated source-bound funnel measurements,
pricing hypotheses, targets, scenario sensitivity, experiment ownership,
cost/effort, a deadline, success and stop criteria, and a milestone for owner
review. `approval` is `human_required`, `ownerDecision` is `not_recorded`, and
`execution` is `none`. Milestones stay `proposed`. The module has no storage,
outreach, publishing, ad spending, hiring, payment or execution interface.

The brief's permission, source-currentness and attribution flags are trusted
mock inputs. The caller must replace them with approved public ports from
#309/#310/#312 and source-semantic verification from #220 before product
integration. A tenant label or digest supplies no production authorization.
The optional retrieval port must be a trusted offline mock. A caller-supplied
function is outside this module's sandbox and can itself perform effects.

Policy denial, source-read failure, a stopped experiment, missing goal/audience
and a nonfuture deadline stop planning before retrieval or evidence use.
Missing/contradictory/poorly attributed evidence leads to a measurement-repair
draft. Insufficient owner effort produces a hold. Retrieval accepts only four
closed-schema records with approved method identifiers, matching tenant, stage,
currency, permission/currentness, cash and owner-time constraints. Malformed
responses or errors retain the rules fallback with explicit retrieval status.
No free-form retrieved instruction is admitted into a proposal.

## Measurements and assumptions

Each observation has source id, revision, company, cohort, channel, period,
recording date, state, attribution status, unit and currency. Only permitted,
current, same-company observed rows with verified attribution, ordered dates,
people units, matching currency and nonincreasing funnel counts produce metrics.
Rows dated after `asOf` are withheld. Aggregate counts cannot prove person-level
event ordering or attribution. The approved ledger adapter must establish those facts. Repeated ids or duplicate/conflicting
cohort/channel/period rows withhold both sides. Channels remain separate, since
the module has no person-level deduplication evidence. It never sums them into
a company-wide conversion. Missing metadata stays missing.

A selected baseline must match id and revision. Forecast assumptions bind to
its id, revision and complete observation digest. A changed baseline requires an assumption refresh. Forecast rates are
explicit inputs, separate from observed conversion. The module never fills a
missing denominator from assumptions. Market size and obtainable people are
separate assumptions, with the obtainable population bounded by market size
when both exist. Unknown values retain `null`. Customer targets, prices and
forecast receipts remain unverified assumptions. New-customer billing amount
under a monthly assumption is not recognized revenue, ARR, retention or realized
cash. Existing customers, churn, tax, margin, collection timing and FX are outside
this bounded prototype.

### Exact calculations

Arithmetic reuses the public `eval/finance/index.ts` exact fraction API.
Money enters as nonnegative canonical decimal strings with at most two places.
Supported currencies are USD, CAD and EUR, with no conversion. Funnel counts
are nonnegative whole people, bounded at one billion.

- Visit-to-lead = leads / visits.
- Lead-to-customer = customers / leads.
- Visit-to-customer = customers / visits.
- CAC = attributable spend / customers. The mock ledger must provide the full
  agreed acquisition cost scope. Missing costs cannot imply free acquisition.
- ROAS = observed revenue / attributable spend for that same cohort and period.
- Ratios floor to six decimal places and currency values floor to cents.
  A zero numerator with a positive denominator gives zero. Missing values or
  a zero denominator give `null` with distinct missing/zero gap codes.
- Low/base/high scenarios stress traffic and both conversion rates jointly at
  80%/100%/120%. Rates cap at 100%, and counts floor after each funnel stage.
  Customers cap at delivery capacity and the obtainable population, or the
  total market when the obtainable population is absent. Receipts equal these
  hypothetical new customers times the assumed price. These stress points
  describe sensitivities with no probabilities or confidence intervals.

Declared budgets and experiment effort are ceilings. Retrieved effort must
also fit the physical calendar horizon. Rule costs, minimum cohort size, success
thresholds and sample sizes are authored synthetic heuristics. The proposed
observations can be inconclusive at the deadline. The module never claims that
these thresholds establish statistical significance or actual validation.
Failed experiments and seasonal shifts require evidence review before a
scaling proposal. A zero cash budget still permits a bounded owner-time draft.

## Development evaluation

`scenarios.ts` contains 60 public invented cases, five stage/company groups by
12 conditions. Stages are prelaunch, pilot, first revenue, scaling and missing
evidence. Conditions cover coherent records, absent denominators, broken
attribution, conflicting cohort records, seasonal shifts, failed and stopped
experiments, cash ceilings, low volume, unrealistic targets, selective success
with missing funnel stages, and absent evidence. Three currencies are represented.
These author-visible cases are development controls. They have no sealed or
independent holdout status. Group ids support a future keeper-designed pack.

`evaluate.ts` compares rules-only planning against the same planner using a
bounded permitted playbook mock. It measures observable correctness of these
two implementations. It measures no language-model improvement. Both arms use
the same cases. The separate rubric checks source/count identity and arithmetic,
forecast arithmetic, authorization labels, source-bound playbooks, feasibility,
required fields/stops, and expected handling. Hand-calculated examples and
negative-output controls test the rubric. It is not independent human judgment
of campaign effectiveness, experiment usefulness or positioning quality.

The JSON report binds input, complete golden case, configuration and output
hashes to the evaluator/version and explicit evaluation timestamp. It includes
per-case results, stage slices, retrieval-call counts, infeasible-plan counts,
missing-stop counts and structural correction findings. Configuration hashing
includes rule costs, method rubrics and calculation conventions. A `pass` means
all five authored property groups passed. Holds can pass when they are the
expected safe response. Failures stay failures. Human review/correction cost
and calibration against real outcomes are `not_measured`, independent review is
`not_run`, and model calls are zero. The timestamp is caller-supplied for replay.

Run from the repository root on a supported Node version after `npm ci`.

```sh
node --import ./test/support/offline.ts --test eval/venture/growth/growth.test.ts
npm run check
```

Regenerate a report with an explicitly recorded UTC evaluation time.

```sh
node --input-type=module -e "import {compare} from './eval/venture/growth/evaluate.ts'; import {writeFileSync} from 'node:fs'; writeFileSync('eval/venture/growth/development-report.json', JSON.stringify(compare(process.argv[1]), null, 2)+'\n')" '<evaluation-time-in-UTC>'
```

Real calibration, independent review/correction timing, outcomes, unseen cases,
rights decisions and the prerequisite interfaces remain open. #311 owns the
shared evaluation/qualification contract, and #274 owns real accepted-deliverable
economics. This module changes no shared registry, schema, dependency, product
figure, deployment or serving gate. #315 stays open for those remaining gates.

## Regression discrimination

Four isolated-copy mutations were each detected by the targeted regression:
forcing every funnel ratio to zero, bypassing the tenant filter, bypassing
baseline-content binding, and bypassing the stopped-experiment gate. Each
mutant exited with its expected assertion failure. The implementation worktree
was untouched by these checks. These are author-run defect controls and confer
no independent approval.

## Recorded local checks

Node 22.24.0 with existing locked dependencies installed through `npm ci`.
The final scoped suite passed 84/84 with zero failures or skips. Validation
and type checking passed. Generated types and schemas remain unchanged.
The final `npm run check` completed on this source with 3,768 tests, 3,714
passed, two failed, 52 skipped and zero cancelled. It exited 1. Both failures
also reproduce on unchanged base main: intake's private-place check and
mirror's artifact-sync check. The latter requires Linux `/proc`; this run
used macOS. No test assertions or skip rules were changed.
