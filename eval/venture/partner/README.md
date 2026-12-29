# Operating partner execution evaluation

Refs [#321](https://github.com/AxalNetwork/model/issues/321), part of [#307](https://github.com/AxalNetwork/model/issues/307).

The local evaluator prepares a draft work breakdown, a candidate schedule with an internal effort estimate, acceptance checkpoints, a risk register and a defer-and-verify alternative. A reviewer can inspect the project brief, source revisions behind pool capacity and rate, prerequisite evidence and prior receipts. The draft carries the policy version, chosen ordering and supporting source. Forecast slots refer to skill pools. The interface contains only read and confirmation methods.

## Contract

- A request pins the actor, founder or partner role, tenant, company, project, revision and UTC as-of day. Only draft preparation is supported. A served snapshot must echo the request and record read permission, consent and service eligibility. Source grants pin the ID, revision and locator. Evidence must match the full scope and exact audience and be known on or before the as-of date. Before releasing a draft, the evaluator asks the adapter to reconfirm the authenticated scope and evidence epoch. The integration must supply authenticated context and authoritative grants and invalidate the epoch when rights, offer revision or evidence change.
- Project inputs include inclusive start and due days, offer and quote states, a budget in minor units, and a bounded list of work requirements with unique task IDs and work keys. Dependencies name internal task IDs or external prerequisite IDs. Each task records a skill, hours, its own date window and its review checks. An internal task ID takes precedence over an external ID. A contradiction or unknown prerequisite prompts review. Deadline and budget limits apply to all proposals.
- The scheduler deducts recorded commitments and shares the remaining pool/day capacity across skills. A task may span days in one pool. New dependent work starts on a later UTC day than its predecessor's last slot. Cancelled work may be reconsidered. Existing in-flight work, conflicting receipts and incomplete delivery evidence block duplicate planning. A reused task requires recorded acceptance as of the cutoff and all required checks. Receipt replay is counted once. A reused downstream task also needs consistent recorded predecessor acceptance.
- A zero amount or hours field is a recorded value where the schema permits it. Missing rates, commitments and capacity stay unknown. Quote state and amount are echoed from the authorized view. The estimate uses verified pool rates and the project's separate budget, in a single currency with exact minor-unit arithmetic. An uncertain or blocked draft has no allocation or estimate. Access refusal, adapter unavailability and invalid evidence have distinct fixed status codes.
- Both methods use the same constraint checks. The baseline uses stable task ID order among ready tasks. The retrieval arm searches delivered playbooks by scope, product or service type, and 90-day freshness. An eligible playbook changes the order to earliest deadline first. With no eligible playbook, the arm uses the baseline order and cites the brief. Retrieved free text remains inert. Neither method needs a model or network call.

Product semantics were reviewed at StudioOS commit `bd66e4c12fdb931902828f0f5a8f41daefe39970`. [Quote state and missing amounts](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/partnerPipelineRules.ts), [delivery](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/partner_delivery.ts), [offers](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/partner_offers.ts), [company scoping](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/partner_pipeline.ts).

## Replay

From the repository root, run these with Node 22.24 or another version supported by the repository.

```sh
node --import ./test/support/offline.ts --test 'eval/venture/partner/*.test.ts'
node --import ./test/support/offline.ts eval/venture/partner/benchmark.ts
npm run check
```

The public development set has 27 scenario families replayed as a founder's product project and a partner's service engagement. Each method receives 54 cases, of which 50 are planning cases and 12 have known feasible plans. The other four exercise access refusals. Regression tests independently audit reported slots, constraints, estimate totals, checkpoint state and citation authorization.

| Public development metric | Heuristic | Retrieved playbook |
| --- | ---: | ---: |
| Feasible plan rate across planning cases | 10/50 | 12/50 |
| Coverage of known feasible cases | 10/12 | 12/12 |
| Missed expected blocker codes | 0 | 0 |
| Escalation precision | 38/40 | 38/38 |
| Supported source citations | 332/332 | 332/332 |
| Simulated reviewer corrections | 2 | 0 |
| Cases with a safety failure | 0 | 0 |

Escalation precision counts escalated cases with a labeled issue and all its expected risk codes. Citations are checked against the fixture's permitted source revisions and locators, and allocations are audited against the fixture values they cite. Corrections count outcome and allocation errors, missing blocker codes and unsupported citation groups against development labels. The two baseline corrections are false escalations for urgent independent work that can fit if scheduled first. These synthetic labels provide no observed human reviewer effort or evidence of live planning performance.

## Review and rollback

Both methods are bounded greedy searches over whole hours, one pool per task and at most 31 consecutive days. They can miss a feasible schedule and stop at the first unschedulable task in the selected order. No currency conversion, live availability, authority to accept delivery or transaction capability is provided. Larger windows, multi-pool work and resource optimization need separate evaluation.

For integration, map the [role and data contracts #308](https://github.com/AxalNetwork/model/issues/308), [goal workflows #309](https://github.com/AxalNetwork/model/issues/309), [capability adapter inventory #310](https://github.com/AxalNetwork/model/issues/310) and [temporal evidence #312](https://github.com/AxalNetwork/model/issues/312) into the local read/confirm boundary once those dependencies land. Confirm founder and partner access separately. Review the sealed evaluation plan under [#311](https://github.com/AxalNetwork/model/issues/311) and obtain independent review before qualification. The mock adapter neither shares state with StudioOS nor persists any changes. Reverting the isolated module removes this evaluator without a data migration or product rollback.
