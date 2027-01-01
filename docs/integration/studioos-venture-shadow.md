# StudioOS venture shadow handoff

The StudioOS Worker remains the owner of customer identity, licences, consent, model routing, usage and admission. `WorkerShadow` rehearses a typed seam with an authenticated fake Worker, a fake admission ledger and a scripted driver. The only output that carries evidence references is an internal proposal for human review. Customer delivery is disabled.

## Product alignment

The read-only comparison used StudioOS `78d678fd44cf54929299a72fca9b5aa24f610505`. `aiRouter` owns task/model choice, the pinned-model refusal and the provider call. `aiAdmission` receives an operation ID, intent digest, tenant, workload, upper bound in whole micro-USD and rate revision. It manages held, attempted, reconciliation, settlement and release. `advisorAccess` checks the current Advisor licence and ownership separately. These product boundaries stay in place. [Router](https://github.com/AxalNetwork/StudioOS/blob/78d678fd44cf54929299a72fca9b5aa24f610505/cloudflare-worker/src/services/aiRouter.ts) · [Admission](https://github.com/AxalNetwork/StudioOS/blob/78d678fd44cf54929299a72fca9b5aa24f610505/cloudflare-worker/src/services/aiAdmission.ts) · [Advisor access](https://github.com/AxalNetwork/StudioOS/blob/78d678fd44cf54929299a72fca9b5aa24f610505/cloudflare-worker/src/services/advisorAccess.ts)

| Responsibility | Existing Worker route | Candidate isolated handoff |
| --- | --- | --- |
| Select a feature and model | Feature task and model policy inside `aiRouter` | Worker can tee an already-admitted synthetic input to a pinned local script or separately approved isolated inference port. A missing candidate leaves the current product selection in place. |
| Admit and reconcile usage | `aiAdmission` and existing usage ledger | The fake Worker confirms the exact held and attempted receipts, then acknowledges the actual charge or reconciliation. A future adapter must derive these receipts from product ledger state. |
| Decide what can leave | Product authorization and output handling | The shadow returns a review artifact in a separate channel. Product release requires its own live authorization and a human verdict. |

## Identity and evidence matrix

| Role | Minimum scoped evidence and consent | Candidate outcome to review |
| --- | --- | --- |
| Founder | Current project membership and a current project brief | A cited hypothesis, milestone or next question the founder can review |
| Investor | Explicit share from the project owner and a shared brief for that project | A screening or diligence outline that stays within the share |
| Advisor | Current Advisor licence, acting identity, active engagement and a scoped engagement note | A preparation or feedback draft for that engagement |
| Operating partner | Current company matches the project's assigned company and its delivery brief | A delivery checklist or editable report outline for that assignment |
| Venture administrator | Explicit project review assignment and a minimized review excerpt | An internal sensitive review draft for the assigned case |
| Engineering agent or system operator | No venture entitlement from engineering identity, support or system role | Engineering evidence or redacted operational totals in their own systems |

A licence alone grants no project evidence. The authenticated Worker constructs an exact intent and checks consent, licence, scope, role and availability. `VentureShadow` rechecks the approved artifact kinds and current entitlement before reads, admission and release. The rehearsal accepts only synthetic IDs. Hosts must keep identity directories, credentials, data stores, caches, context and telemetry partitioned. Evidence and prompt text grant no runtime capability. Tools are limited to the host's read callback. [Venture authority ADR](../decisions/0009-venture-shadow-authority.md)

## Wire contract and reconciliation

`axal.studioos-shadow/1` wraps the `security/venture` request. It binds the operation, authenticated role and scope, project-relative goal ID, consent revision, evidence snapshot revision and digest, terms and gate versions, exact model artifact and qualification, evidence IDs, token and wall-time limits, rate revision and whole micro-USD cap. Cancellation is an out-of-band signal. Every evidence digest covers the scoped artifact including its revision and content. The fake Worker supplies live consent, the exact intent fingerprint, qualification, the shadow switch and the kill-switch state. The original request never supplies those answers.

1. Reject invalid requests, wrong scope, withdrawn consent, unapproved evidence, old gates or unavailable permission before holding budget. Scope the operation key to the authenticated actor, tenant and project. The fake Worker ledger binds that key to the exact intent. An unchanged retry neither repeats the attempt nor returns a saved proposal. A change to the same operation refuses. The fake admission ledger is the restart boundary in the fixture. The rehearsal keeps only a bounded process-local record of submitted operations.
2. Reserve up to the exact cap. Validate the returned operation, digest, stated transition, amount and freshness through the live authorization checks, then record an attempted receipt. Revocation or cancellation after a hold and before a script invocation releases the known unused hold. An unconfirmed hold or attempt requires product reconciliation. The script runs only after a confirmed attempt and another grant check.
3. Settle known usage at the actual amount, including overages, even if a draft cannot be used. If a script fails, gives incomplete metering, answers for another model or ignores cancellation, the operation requires reconciliation. A missing settlement acknowledgement also suppresses the draft. The mock records an acknowledged `reconcile` transition for unknown script outcomes. An unreadable ledger write leaves the product ledger as the source for operator reconciliation. The script is never retried automatically and users get the human fallback.
4. Return `refused`, `unknown` or `proposed`. The first two contain only the version and state. A proposal binds the intent, admitted evidence references, authority scope and settlement receipt by digest and requires review. It contains no customer text, customer identity, streamed content or callable action. Digests are audit identifiers. Approval of a digest conveys no permission.

The fixture checks admission and release at separate points. The request deadline bounds waiting on authority, evidence, admission and the script. Ledger cleanup has a separate one-second allowance. The future product must make consent and release atomic or equivalent, apply cooperative cancellation in its execution boundary, and persist the idempotency and accounting transitions. A stopped waiter does not prove a provider stopped. Role, model, policy or rate changes require an explicit new intent and prevent replaying an old approval.

## Independent gates and rollback

| Stage | Required independent approvals and evidence |
| --- | --- |
| Offline rehearsal | Author tests and a separate S01 security and S06 interface review. Review the role × purpose × scope matrix, refusal redaction, expiry, cancellation and reconciliation. The #104 engineering mapping decision is separate. |
| Product shadow using any real data | Product owner approval and a separate reviewed product PR. Legal/privacy and data owners approve consent, terms, evidence rights, role/company isolation and retention. Independent S06 evaluation and licence review cover the exact model and runtime. Operations approves reconciled cost and capacity, telemetry suppression and a tested kill switch. Compare the candidate alongside the existing router only in the restricted review channel. |
| Limited customer-facing pilot | Separate product-owner and commercial sign-off under #271, live security review and a new approved product change. Confirm effective terms and rights, exact versioned gates, role-specific independent evaluation, readable provenance, a human review authority, current permission immediately before delivery, and tested support, suspension and rollback. Have the product owner choose the eligible roles and tenants and approve expected buyer-visible outcomes. [Commercial gates](https://github.com/AxalNetwork/model/issues/271) · [Independent venture evaluation](https://github.com/AxalNetwork/model/issues/311) |

Operator playbook for a future approved stage. Suspend the shadow path on grant, terms, model, price, receipt or data-boundary failures. Keep the existing router and human support path available. Match every attempted operation against the product ledger, settle known spend and retain unknowns for manual reconciliation. Log redacted state, latency and budget counters only. Preserve operation receipts in the restricted product ledger. Record the version and scope withdrawn, the timestamp, independent reviewer and reconciliation verdict. A rollback to a prior version needs a current qualification and gate decision, plus fresh admission. The offline rollback reverts these mock files and docs. No database or deployment changes are part of the rehearsal.

## Proposed product follow-ups

- StudioOS identity and data owners can specify how current licences, company assignments, shares and artifact rights map to the Worker handoff. Compare each binding with the SHA-pinned capability inventory before allowing real evidence. [Capability inventory](../workflows/VENTURE_CAPABILITIES.md)
- The Worker and accounting owners can specify a synthetic side-by-side tee through `aiRouter` and `aiAdmission` and demonstrate exact intent binding across restart. Validate the existing route's output, duplicate admission, cancellation and reconciliation using synthetic cases before any real-data shadow.
- Product operations can rehearse suspension, a stale-version rollback, redacted reporting and human fallback. Make the receipt trace and the permissions-at-release test available for independent review before a pilot decision.

## Offline verification

```sh
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test security/venture/admission.test.ts test/integration/studioos-shadow.test.ts
AXAL_REQUIRE_PYTHON=1 npm run check
```

The signed engineering preflight and product mock are independent. The mock uses #333's role and evidence policy and a fake Worker/D1 port. The synthetic burst exercises 12 distinct intents with a peak of four scripts and eight refusals before any ledger mutation for those refused intents. These measurements exercise the bounded fixture. They make no claim about product throughput, risk calibration, or model quality.
