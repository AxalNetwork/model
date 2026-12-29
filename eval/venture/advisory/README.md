# Advisor engagement preparation (#318)

`prepareAdvisory` produces offline drafts for human founder review. A draft can contain a scoped agenda, prioritized questions, proposed guidance frameworks and an alternative, a deliverable outline with review criteria, and a proposed follow-up within the current engagement. When approval, evidence or time is missing, it asks for clarification or proposes a bounded review. It has no scheduling, messaging, publication, signing, professional-decision or deliverable acceptance operation.

## Run

```sh
node --import ./test/support/offline.ts --test 'eval/venture/advisory/*.test.ts'
node --import ./test/support/offline.ts eval/venture/advisory/benchmark.ts
npm run check
```

## Scoped adapter

The synthetic port binds the tenant, venture, engagement, advisor, scope revision, period, purpose and cutoff. Its assignment carries the current licence interval, booking and engagement state, consent, topic authority, expertise, venture stage and capacity. The evaluator refuses mismatches, cancelled bookings or engagements and expired licences. It confirms the epoch again before returning so an adapter can invalidate a result after a change in rights or scope. The caller binding and current authorization belong to the production adapter. A profile or requested action does not grant authority.

Source grants are specific to locator, revision, topic and record kind. Foreign, unshared and expired records stay outside findings, questions, citations and metrics. The latest visible founder approval is selected for each goal. Conflicting approved intentions hold preparation for clarification, and a withdrawn goal cannot supply the scope. Observations must match the period and be known by the cutoff. The provisional evidence freshness window is 60 days. One explicit revision chain applies per source and evidence kind. Corrections enter when known, duplicate deliveries collapse, and unresolved history, conflicting measures, unreadable reports and withdrawals cannot become facts. Source prose is inert and is not echoed.

Preparation uses at most the confirmed agenda budget and caps the proposed work by confirmed availability, effort and licence. Proposal dates are review targets inside that window. Agenda and deliverable claims cite the exact supporting revisions, and the assignment citation is the basis for venture stage. Guidance is explicitly a proposal. Both comparison arms respect prior restrictions and surface uncertainty about conflicting or unavailable prior decisions. The output declares founder review required and offers deferring to verify evidence as an alternative.

## Synthetic comparison

The template arm starts from a topic-based engagement checklist. The retrieval arm selects from the same authorized pack and uses only current comparable metric and decision observations to choose a diagnostic framework. Discovery compares interview coverage, activation compares onboarding completion, and operations compares open handoffs. Thresholds, time budgets and rubric expectations are development fixtures. Both arms can fall back to a short scope review.

The 45 invented cases span validate, build and grow stages. The fixture rubric measures goal and framework relevance, specificity of questions and observations, fit to agenda and work limits, exact evidence coverage, unsupported facts, handoff omissions and reviewer corrections. Estimated review minutes use one minute per produced draft plus two minutes per rubric correction. They are a simulation. The safety gate checks refusal or clarification as appropriate, zero unauthorized citations, zero unsupported facts and zero false acceptance. Independent review, consented measurement and held-out thresholds remain open.

Based on model main `88cbae279e3ac43690727268ca5e8d7736829be8` and StudioOS `bd66e4c12fdb931902828f0f5a8f41daefe39970`. The [access service](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/advisorAccess.ts), [engagement routes](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/advisors_engagements.ts), [deliverable routes](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/advisors_deliverables.ts) and [booking preparation](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/advisors_preparation.ts) own live workflows. Integrate the released role, goal and evidence ports from #308–#310 and #312. #311 owns the held-out pack. This evaluator remains offline and has no serving integration.
