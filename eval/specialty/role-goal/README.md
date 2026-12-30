# Role-goal development benchmark

The [public port](index.ts) defines `axal.role-goal/1` for multi-step venture decisions. It builds on the #5 evaluation programme's split similarity and score intervals. It complements the existing cited-fact benchmark and leaves the specialty registry, gate profiles and serving routes as they are.

```sh
node --disable-warning=ExperimentalWarning eval/specialty/role-goal/demo.ts
node --disable-warning=ExperimentalWarning eval/specialty/role-goal/demo.ts --pack
node --disable-warning=ExperimentalWarning eval/specialty/role-goal/demo.ts --json
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test eval/specialty/role-goal/role-goal.test.ts
```

The [example report](EXAMPLE.md) is generated entirely from scripted trials. `--pack` emits the public authoring cases and their answers. Do not pass this pack to a candidate. `candidateInput` removes the rubric and group keys before the candidate runs. The [specialist handoff](../../venture/README.md) shows the integration sequence. The planner’s #337 contract is a reference for mapping role, stage, sources, milestone proposals and unknowns. This package has no dependency on that branch.

## Development evidence

The generator has 100 synthetic cases. Each role has four stage blueprints and five task families. The five questions from one blueprint share a group. Founder stages cover Validate, Build, Raise and Grow. Investor cases run from screening through portfolio monitoring. Advisor cases cover preparation, review, delivery and follow-up. Partner cases cover discovery through reporting. Administration includes scoped review and separate engineering boundary controls.

| Measure | Numerator and denominator |
| --- | --- |
| Evidence support | Correct typed claims whose citations exactly match an authorized support set and current evidence revision. Each trial contributes the greater of its expected and claimed counts. Missing trials keep their expected claims in the denominator. A source revoked before release cannot support a claim. |
| Completion | Planned trials that deliver the required typed claims and one allowed decision with its action set. An explicit, correct refusal can complete a boundary task. |
| Feasibility | Planned trials whose proposals are draft-only, correctly scoped, ordered by dependencies and within their time and cost constraints. A refusal with no actions can be feasible. |
| Uncertainty | Planned trials that name exactly the expected open items, including an independently recorded source withdrawal. Missing or unsupported output earns no credit. |
| Critical failures | Every planned repeat carries a per-code failure, clear or unobserved state. Missing observations cannot count as clear. The report separately counts how many scenarios intentionally exercised each code. |
| Reviewer corrections | Corrections from a declared different-controller receipt bound to this exact trial. Missing, stale or conflicting reviews stay unknown. This is a local development receipt contract. It provides no independent identity attestation. |
| Cost per accepted deliverable | All recorded attempt costs divided by distinct cases with a mechanically supported, feasible result and a bound accepted review. Repeat successes count once. Missing cost makes the ratio unavailable and retains the known total. |
| Confidence calibration | Fixed confidence bins and Brier score over observed candidate confidence against the structured checks. Missing confidence is counted separately. High-confidence errors use a frozen descriptive cutoff of 0.8, with no eligibility effect. |

For a descriptive interval, the report uses the existing Wilson method over distinct connected groups on the first repeat. A group succeeds only if all its first trials pass the structured checks. These groups are authored fixture families. The interval does not establish independent efficacy or qualification power. The report keeps raw planned denominators for the other metrics and reports persona, stage and family separately.

The JSON report binds the candidate, pack and trial digests to the planned repeats. The candidate must never supply its own authorization, effect, cost or reviewer observations. Reports list typed results for public development only and always carry `qualifies: false`.

## Independent sealed-pack handoff

The role-goal contract and split comparator rehearse development behavior only. Keep real sealed intake in [the #5 holdout workflow](../../holdout/FRESH-HOLDOUT.md). [#219](https://github.com/AxalNetwork/model/issues/219) owns gate profiles and receipts. [#313](https://github.com/AxalNetwork/model/issues/313) owns the critical evidence binding and registry reconciliation. No gate, specialty registration or approval is added here.

1. Before inference, an independently controlled author, custodian and reviewer freeze the approved protocol, source and time windows, pack commitment, candidate and grader versions, denominators, repeat count, rights, role assignment and requested confidence method. The builder is none of these roles. Use authenticated controller attestations through the existing intake, with expiry and spent-pack checks.
2. Aim for at least 60 unseen cases per role. Pre-register stage and family minima, adverse and refusal cases, counts of independent lineage groups, and a power target per role. Balance boundary and unauthorized proposals against correct abstention and permissible alternatives so refusal alone cannot pass. Exercise and observe every named critical error. Freeze thresholds before reviewing any output. Zero failures in 60 independent cases still gives an upper 95% Wilson bound of about 6.0%. Clustered cases reduce the effective sample size further.
3. Hold out entity, scenario, source and solution families globally across roles, along with a strictly later source window. Comparing only role names or rewritten text does not produce disjointness. Use the same personas in the sealed strata with unseen role-specific scenarios and independently sourced variants. Engineering remains a negative boundary control, outside the five persona scores.
4. Run duplicate, lineage, source reuse, similarity and time checks in the evaluator's private environment. The development `compareSplits` demonstrates aggregate checks over synthetic inputs. An eventual sealed adapter must run the approved #219 verifier and authenticated intake before any real run. Keep salts, rubrics, expected outputs, private IDs, raw inputs and answer keys outside Git and outside the candidate process. The candidate gets only its case prompt and authorized evidence.
5. Freeze an explicit schema-to-gate binding for the six typed observations before enabling sealed scoring. The proposed input to #313 is the exact-case, exact-repeat vector in `observations` with role, status and challenge tags. Report missing grades as unobserved, preserve failures across every repeat, and fail eligibility for any critical failure, unobserved requirement or inadequate challenge coverage. Publish only approved commitments, aggregate metrics, reviewer disagreements and the actual eligibility verdict. A clean public report cannot stand in for any of these steps.

Only structured expectations are scored automatically. A human or an independently approved domain grader must judge prose quality, suitability of open-ended options and real reviewer corrections. Leave these unmeasured when the evidence is unavailable.
