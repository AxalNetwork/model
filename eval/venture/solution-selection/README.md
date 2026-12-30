# Venture solution discovery, #316

Offline decision-support prototype in `eval/venture/solution-selection/`.
Import its public functions and types through `index.ts`.

## Problem, requirements and decision flow

`draftRequirements({domain, problem})` produces a domain checklist, a portable-exit
question and unresolved owner questions. The domains are software,
infrastructure, operations and product development. Its status stays
`needs-user-confirmation`. It preserves the problem as untrusted text. Arbitrary
prose needs human interpretation. The owner confirms observable requirements,
hard constraints, the cost horizon and comparison weights before selection.

`select(brief, catalog, proposals)` validates three separate closed JSON values,
checks the catalog and preference pins, applies hard constraints, and ranks the
remaining alternatives. `discover(brief, catalog, research?)` uses the same
solver, with one optional research projection. It defaults to rules using
available catalog references. Build, buy, partner, outsource and no-action
records use the same feasibility checks. A no-action option must still satisfy
every mandatory requirement. Fewer than two feasible alternatives produces an
explicit gap. Zero feasible alternatives produces a hold with rejection reasons.

## JSON contract

The complete local JSON schemas and TypeScript shapes live in `contract.ts`.
The output shape is `Packet` in `index.ts`. Additional properties are rejected.
All payloads are ordinary JSON. Digests use the repository's canonical hashing.

| Value | Required content |
| --- | --- |
| Brief | Tenant, domain, problem, confirmed requirement list, owner, as-of date, policy/read state, catalog pin, pinned weights and hard constraints |
| Requirement | Stable id, capability key, description and must/nice/forbid priority |
| Constraints | Budget/currency/one-time-or-monthly horizon, maximum hours/days, permitted regions/modes/integrations, encryption/isolation, lock-in/migration and rollback ceilings |
| Weights | User revision, six integer criterion weights summing to 100, explicit sensitivity step and matching content pin |
| Catalog entry | Id/revision/scope/permission/currentness, pinned source identity/date/content, subject/version/verification/capabilities/technology/security/residency, delivery mode, architecture, operating assumptions, integrations and explicit estimate ranges |
| Proposal | Id, catalog id/revision and complete catalog-entry digest |
| Research reply | Snapshot, #22 result status and at most eight proposal references |
| Packet | Version/input/catalog/configuration/output digests, normalized problem/requirements/constraints/weights, feasible matrix, rejected references/reasons, exact winners/ties, sensitivity cases, gaps and proposed capability handoff |

A proposal is a reference, for example the following invented shape.

```json
{
  "id": "build",
  "catalogId": "build",
  "revision": 1,
  "digest": "sha256:0000000000000000000000000000000000000000000000000000000000000000"
}
```

The example digest is a placeholder. Runnable complete payloads are exported by
`fixture(domain)` and `cases` in `scenarios.ts`. `refs(catalog)` derives the exact
reference digests. The caller computes `catalogPin` with `digestOf(catalog)` and
pins explicit preferences with `weightPin(revision, values, sensitivityStep)`.
Every weight revision is retained in the output, including a revision whose
numbers happen to match an earlier version.

## Evidence and hard constraints

The trusted catalog is separate from candidate/research output. Its permission,
currentness, verification and source metadata are provisional mock adapter
inputs. A matching digest detects content changes and supplies no independent
verification of a service's existence. Real catalogs require approved rights
and source-semantic checks from #310/#312/#22. Invented development records
are labeled synthetic. Their source commit fields are synthetic fixture pins.
Real vendor existence, version and claims remain pending approved adapters.

Candidate references must match the exact catalog revision and digest.
Unavailable, withdrawn, wrong-company, unsupported, nonexistent, conflicted,
expired or future-dated sources are withheld. Source facts must match their
content digest. Duplicate ids and conflicting subject/version records withhold
the ambiguous record. Candidate output cannot introduce new factual fields,
vendor promises, pricing or technologies. Errors retain generic unavailable
states and exclude upstream error text.

Hard constraints precede all weights. The solver checks mandatory and forbidden
capabilities, allowed delivery mode, worst-case cost/effort, comparable currency
and billing period, time-to-value, residency, encryption, tenant isolation,
integration allowlist, lock-in, migration and reversal time. Unknown mandatory
values remain unavailable. Cost and effort ranges must be ordered. Effort must
fit the physical calendar duration. Zero values remain distinct from unknowns.
Currency values are bounded nonnegative decimal strings with at most two places.
No FX, annualization or amortization is inferred. The owner must use a consistent
cost scope/horizon across alternatives and include recurring/integration costs
where relevant. Estimates stay explicitly assumed.

## Weighted comparison and sensitivity

The six criteria are cost, effort, time, lock-in, migration and reversibility.
Weights are supplied by the user. There are no runtime default weights.
The deterministic utility is headroom under the user's ceiling, `(ceiling -
worst-case value) / ceiling`. A feasible zero value under a zero ceiling has
utility one. Cost is expressed in cents, effort in hours, time/reversal in days.
Risk classes encode none/low/medium/high as 0/1/2/3. This linear ordinal encoding
is an authored preference convention, subject to owner review. It is not a
measured vendor-quality score. The matrix exposes each value, ceiling and exact
utility fraction so the owner can inspect the convention.

Weighted sums use the existing exact fraction API in `eval/finance/index.ts`.
Output includes exact numerator/denominator and basis points rounded down.
Ordering compares exact fractions before the stable identifier tie-break.
Sensitivity transfers the user-set number of percentage points from each
eligible criterion to every other criterion. Sums remain 100. At most 30
perturbations report their complete weights, tied winners and actual winner
changes. A step with no eligible transfer produces an explicit gap.
All scores express preferences under stated estimates. Business benefit,
security approval and statistical probabilities require separate evidence.

Each feasible alternative includes technology/architecture, integration burden,
operating assumptions, risks, estimated cost/effort/time, and a proposed
reversible experiment with owner, ceilings, a stopping condition and rollback.
The owner must verify trial scope, export and exit terms before committing.
`approval` remains `human_required`, `ownerDecision` remains `not_recorded`,
`execution` is `none`, and every experiment stays `proposed`.

## Existing StudioOS capabilities and handoff

Two read contracts were inspected at the issue's exact StudioOS source pin,
`bd66e4c12fdb931902828f0f5a8f41daefe39970`. The module matches confirmed
capability keys to those source observations. A comparison requirement can use
existing study alternatives, and a decision-history requirement can use existing
study decisions. Availability is labeled `verified-at-pin`, live availability
is `not_checked`, and caller authorization requires a product check. Source
locations and exact route/mount quotations accompany each match. These records
supply no invented implementation cost.

The observed contracts are GET
`/api/research/projects/:uid/study/alternatives` and GET
`/api/research/projects/:uid/study/decisions`.
[Alternatives source](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/research_study_alternatives.ts#L321),
[decisions source](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/research_study_decisions.ts#L26).

A capability match produces a `WorkRequest`-shaped proposal for #28's public
`src/planning/spec/index.ts` contract. Its status is `requires-planner-review`
and `remoteMutation` is `disabled`. It lists current source, caller permissions,
duplicate work, ownership and human approval as required checks. It neither
opens product issues nor invokes product routes. #310 owns a future approved
capability inventory. These two observations are a bounded provisional map.

## Research boundary and development evaluation

#22 owns research execution. `ResearchReply` reuses its public `ResearchResult`
snapshot/status types, projected into local pinned references. A future adapter
must map the approved #22 evidence snapshot into this catalog projection.
This prototype executes a synchronous trusted offline mock. Its query binds
company, domain, catalog snapshot and a hard limit of eight. Stale, partial,
malformed or failed replies fall back to the rules baseline with an explicit
unavailable gap. There are no retries or recursive readers. A caller-supplied
function is outside this module's sandbox and must itself honor offline limits.

The 40 public authored cases span four company/domain groups and ten conditions.
They include build/buy alternatives, ceilings, absent API/capability evidence,
residency mismatch, expired vendors, changed constraints, integration tradeoffs,
contradictory requirements, unsupported vendor claims and prompt injection.
All five delivery modes appear in the fixtures. The report compares rules with
authored references and the same solver receiving a bounded research mock.
These are implementation controls. Equal results establish no research or
model reasoning gain. The rule/reference arm is scripted rather than a timed
manual human baseline.

The observable rubric grades hard feasibility, source support, expected
handling, human/effect boundaries and complete reversal proposals. Separate
arithmetic assertions and negative-output controls catch invented scores and
facts. A pass can represent a correctly withheld proposal. Per-case proposed
counts preserve empty cases. The feasible-proposal share uses returned
alternatives as its denominator. It is not a success rate over customer
requests. Per-case mode sets record alternative diversity; sensitivity cases
and winner changes remain visible. Exact inputs, golden cases, preferences,
configuration and outputs are digest-bound. The timestamp is caller-supplied
for replay. Independent human review effort stays `not_measured`, independent
review stays `not_run`, and model calls are zero.

After `npm ci`, run these commands from the repository root.

```sh
node --import ./test/support/offline.ts --test eval/venture/solution-selection/selection.test.ts
npm run check
```

Regenerate a report with an explicitly recorded UTC evaluation time.

```sh
node --input-type=module -e "import {compare} from './eval/venture/solution-selection/evaluate.ts'; import {writeFileSync} from 'node:fs'; writeFileSync('eval/venture/solution-selection/development-report.json', JSON.stringify(compare(process.argv[1]), null, 2)+'\n')" '<evaluation-time-in-UTC>'
```

#309/#310/#311/#312/#22/#28 remain open. Local contracts await their approved
public interfaces. Independent review, keeper-designed unseen cases, real
measurements and rights decisions remain gates. Keep #316 open. Root files,
shared registries, dependencies, generated schemas, serving and product state
are outside this scoped change.

## Regression discrimination

Four deliberate defects in isolated copies were detected by their targeted
assertions, 4/4: bypassing the budget ceiling, preference content pin, catalog
snapshot pin and research snapshot check. The implementation worktree stayed
intact. These checks are author-run defect controls and confer no independent
approval.

## Recorded local validation

Node 22.24.0 with the existing locked dependencies installed through `npm ci`.
The final scoped suite passed 61/61, with zero failures/skips. Type checking and
validation passed. Validation compiled 15 schemas and scanned 1,697 files with
zero problems. The full `npm run check` on the final source completed with
3,745 tests, 3,691 passed, two failed, 52 skipped and zero cancelled. It exited 1.
Both failures also reproduce on unchanged base main: intake's private-place
check and mirror's artifact-sync check. The latter requires Linux `/proc`;
this run used macOS. Test assertions and skip rules were preserved.
