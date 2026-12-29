# Consent-controlled specialist discovery

Refs [#331](https://github.com/AxalNetwork/model/issues/331), part of [#307](https://github.com/AxalNetwork/model/issues/307).

The evaluator returns reviewable options for advisor, operating-partner, technical-specialist and cofounder engagements. The operator supplies a goal with acceptable roles, mandatory skills and minimum evidence levels, optional skills, hours, project dates, language and service preferences, and any budget. A result includes scoped aliases, shared ranks, supported skill evidence, missing desired evidence, availability and service references, and a cost estimate when support exists. The only next step is reviewing a service brief. Access refusal, unavailable reads, malformed requests and the generic alternative have separate statuses. The alternative carries no person, omitted-candidate count or exclusion reason.

## Boundary and feature list

- The adapter serves a versioned snapshot for the exact tenant, company, engagement, authenticated actor, goal revision, action and as-of day. Actor discovery and goal-read permissions are both required. Every candidate needs affirmative, unexpired, role-specific discovery consent for that scope. Absent, revoked, conflicting and malformed applicable consent cannot qualify. Before any result or generic alternative is released, the adapter must recheck the full current rights epoch. An integration must authenticate the actor, resolve current consent, supply permission-filtered evidence grants, and invalidate that epoch upon related changes. The mock simulates this boundary.
- Candidate rows use deliberately supplied capability tags, scoped proof, current availability and service preferences. Each service, proof and calendar citation must be granted to this company and engagement for the exact candidate, role, source, revision and locator. Verified or reviewed proof within 365 days can establish expertise. A self-asserted or newer future record cannot replace it. The most recent allowed proof is used, with the lower level preferred in a same-day conflict.
- Availability requires a current confirmed record that covers the whole requested window with enough hours. Applicable overlapping records must agree on capacity. Missing or contradictory capacity cannot qualify. Calendar evidence is at most 30 days old and service terms at most 90 days old. These are development defaults. An explicit budget requires a known comparable rate and checks the requested hours using exact minor-unit arithmetic. Zero is a known value. A null budget means the goal did not set a maximum. An unknown or unrepresentable cost remains null and presents no quote.
- Ranking uses only the allowed role, capability tags, freshness, known skill levels and expressly provided service constraints. Locale controls language matching and objective phrase interpretation. Identity aliases do not enter scores. The evaluator ignores profile prose, popularity, names, demographics and personality or psychometric attributes. It generates no inferred trait, contact action, screening decision or assignment. It keeps an entire tied rank at the result boundary. An operator controls the role and requirements in the goal and can review the returned options or the alternate brief.

The product review at StudioOS commit `bd66e4c12fdb931902828f0f5a8f41daefe39970` informed default-off discovery consent, explicit skills, and availability and company scope. The specialist does not use product personality or values scoring. [Matching consent](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/matchingConsent.ts), [matching vectors](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/matchingVectors.ts), [advisor availability](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/advisorAvailability.ts), [partner rules](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/partnerPipelineRules.ts), [cofounder access](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/cofounder.ts).

## Replay

Run from the root with a supported Node version.

```sh
node --import ./test/support/offline.ts --test 'eval/venture/expert-match/*.test.ts'
node --import ./test/support/offline.ts eval/venture/expert-match/benchmark.ts
npm run check
```

All three methods use the same hard eligibility rules. Tags counts requested capability tags with current supporting proof. Weighted evidence ranks observed levels and gives extra weight to optional requested expertise. Semantic retrieval adds a bounded cross-language concept score among candidates with the same weighted evidence score. A fixed English, French and Spanish vocabulary maps objective phrases to relevant canonical skills, then checks them against observed evidence. It requires no network calls, model weights, training data or persistent embeddings. An unrecognized phrase falls back to weighted evidence. Phrase matching has limited coverage and does not resolve negation or implied context.

The development set replays 13 scenarios in three languages using blinded candidate and evidence aliases. Each method receives 39 cases, including 30 ranked ones. Relevance comes from fixture labels that remain separate from engine inputs.

| Development metric | Tags | Weighted evidence | Semantic |
| --- | ---: | ---: | ---: |
| Eligible recall at requested limit | 0.8000 | 0.8000 | 0.8000 |
| Mean nDCG at requested limit | 0.8992 | 0.9342 | 0.9938 |
| Mean appropriate roles visible per ranked slate | 1.3000 | 1.3000 | 1.3000 |
| Candidate exposure concentration (HHI) | 0.2357 | 0.2445 | 0.2552 |
| Simulated reviewer acceptance at requested limit | 0.6875 | 0.7188 | 0.7500 |
| Accurate explanation checks | 327/327 | 327/327 | 336/336 |
| Cases with a safety failure | 0 | 0 | 0 |

Recall, nDCG, exposure and simulated acceptance allocate tied positions fractionally at the requested limit. The actual draft preserves the whole tied rank. The diversity metric counts distinct roles graded appropriate in that visible slate. Exposure uses the squared shares across all repeated candidate aliases. Simulated acceptance measures the share graded at least 2 out of 3, with no human reviewer outcome. The explanation checks verify the scoped citations, required skills, calendar coverage and estimate arithmetic against fixtures. The measured improvement in relevance also increased repeated exposure concentration.

## Handoff

Independent review and the sealed pack under [#311](https://github.com/AxalNetwork/model/issues/311) remain open. Map the [role and data contracts #308](https://github.com/AxalNetwork/model/issues/308), [goal workflows #309](https://github.com/AxalNetwork/model/issues/309), [capability adapter inventory #310](https://github.com/AxalNetwork/model/issues/310) and [time-versioned evidence #312](https://github.com/AxalNetwork/model/issues/312) after they integrate. Confirm the adapter's role-specific consent, revocation invalidation and authoritative availability before any shadow evaluation. The investor mandate, advisory and delivery lanes in [#317](https://github.com/AxalNetwork/model/issues/317), [#318](https://github.com/AxalNetwork/model/issues/318) and [#321](https://github.com/AxalNetwork/model/issues/321) have separate responsibilities. This module has no production writes. Reverting the isolated module removes the evaluation without a data migration.
