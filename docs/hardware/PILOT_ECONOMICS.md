# Synthetic pilot economics (#24, #274)

The rehearsal pairs 180 fictional workflow-comparison cases across deterministic, assisted and manual review paths. Every case has two pinned fictional source digests and one of three complexity bands. The rubric allows one correction, requires supported citations, and treats a critical error as a stop. A simulated human override can reject an output. The planner, source, timing, budget and verdict data are reproducible fixtures.

```bash
node bench/qualification/pilot.ts closed
node bench/qualification/pilot.ts missing-energy
node bench/qualification/pilot.ts critical-error
node bench/models/programme-bench.ts 200
```

The report keeps rejected, abandoned, ungraded and retried work in the cohort. Cost per accepted deliverable divides all attributable spend by the unique accepted cases, including preparation or review labor charged by the fixture. A missing cost or zero acceptances withholds that ratio. The `stagesMs` fields separate review wait from active review, preparation, execution, verification, correction and delivery. A p95 needs 100 observations. The review and receipt records in this rehearsal use synthetic subjects and a scripted reviewer.

Sensitivity scenarios scale the same cohort to 30, 100 and 300 planned cases. The report shows the fixture's capacity utilization, setup amortized over 36 months, separate support and fixed capacity allowances, and variable spend. Fixture rates and times test the accounting. Commercial pricing, margins, buyer demand and native model performance remain unmeasured.

## Approved measurement

Before a measurement, independently freeze the deliverable, evaluation split, source and model pins, complexity bands, approval, decision owner, correction cap, service targets and every required cost meter. Run deterministic, assisted and manual-review arms on the same permitted tasks. Capture elapsed and active operator time, every ledger attempt and the unique final reviewer verdict. Record missing readings explicitly and reconcile uncertain charges before considering another effect. Keep operational inputs and evidence private and share an aggregate after independent review.

For requalification, use the existing pinned comparison manifests and holdout procedure. The L3 cohort of 50 real tasks still requires separate authority, eligible inputs, independent graders and complete evidence. [Qualification guide](../qualification/README.md)
