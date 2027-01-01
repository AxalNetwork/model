# ADR 0010: Synthetic venture goal plans and user-controlled context

Status: Proposed

Scope: [#309](https://github.com/AxalNetwork/model/issues/309) and [#332](https://github.com/AxalNetwork/model/issues/332)

## Decision

Use `src/planner/goals/index.ts` as the public port for `axal.venture-goals/1`. The stage planner uses the existing planner's dependency ordering. Venture goals use the role, purpose, scope and entitlement types from [#308](https://github.com/AxalNetwork/model/issues/308). The role in a request is checked against the host's authenticated caller on every read. Administrators have their own #308 purpose and no goal workflow. Engineering identity and repository permissions have no conversion into venture grants.

| Persona | Stages | Required grant basis and artifact |
| --- | --- | --- |
| Founder | Validate, Build, Raise, Grow | Project membership and project brief |
| Investor | Screen, Diligence, IC, Monitor | Explicit share and shared brief |
| Advisor | Prepare, Review, Deliver | Active engagement and engagement note |
| Operating partner | Discover, Quote, Execute, Report | Company assignment and delivery brief |

Product references are pinned to StudioOS `bd66e4c12fdb931902828f0f5a8f41daefe39970`. [Role navigation](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/frontend/src/workspaces/zoneActionsByRole.js) supplies the role-specific work areas. [Validate next action](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/services/validateNextAction.ts) anchors the distinction between suggesting work and acting on it. [Learning plans](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/learning_plan.ts), [skill workflows](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/skill_workflows.ts) and [work items](https://github.com/AxalNetwork/StudioOS/blob/bd66e4c12fdb931902828f0f5a8f41daefe39970/cloudflare-worker/src/routes/work_items.ts) remain product-owned. The role-requests path cited in #332 was unavailable at that pin. The table maps these work areas to synthetic artifact contracts. Live role and read API mappings still require product verification.

PR #337 merged into the authorization branch at `9880e9e178ec5440f04de31bd89448a34cab208e`. Main `10da327cbc7d8f2729b425ff1fe28b5993899398` received the authorization dependency through #333. The planner, schema, fixtures and this decision are carried forward from #337 with main's current CI. #341 supplies a separate synthetic venture evidence read port. Mapping that port to this planner and independently qualifying the planner through #311 remain integration work.

| Planner stages in order | Candidate read IDs from the #341 inventory | Product actions outside the planner port |
| --- | --- | --- |
| Validate, Build, Raise, Grow | `validate-board`, `build-roadmap`, `raise-round`, `grow-results` | Accept a hypothesis or submit a financing decision |
| Screen, Diligence, IC, Monitor | `investor-screen`, `investor-diligence`, `investor-ic`, `investor-health` | Vote or record an investment decision |
| Prepare, Review, Deliver | `advisor-prep`, `advisor-proof`, `advisor-delivery` | Deliver work to an engagement |
| Discover, Quote, Execute, Report | `partner-discovery`, `partner-quote`, `partner-milestones`, `partner-report` | Issue a quote or send a report |

These are source references for host review. An `axal.venture-evidence/1` observation identifies a traced read with a revision and value. The host still needs to verify that observation against the specific milestone and supply the planner's scoped source ID, digest, grant revision and observation time. Measured zero remains a value. Absent, denied, unknown or failed reads provide no positive milestone evidence. The inventory reports incomplete product read chains, so the planner uses the synthetic host fixtures here. [Product capability inventory](../../docs/workflows/VENTURE_CAPABILITIES.md)

### Decisions and replanning

The trusted host supplies the user's declaration, including hypothesis, success measure, time budget, deadline and ambiguity state. It supplies evidence with a scope, source ID, revision, digest and grant revision. Trust in digests and evidence states comes from the host. A digest is useful for detecting a changed packet and conveys no authority by itself.

Every stage has an evidence dependency. Only a current, authorized, verified observation can satisfy it. The packet identifies the goal as a user statement, the hypothesis as an assumption and the proposal as a suggestion. Milestone observations retain the original state and source, including user statements, assumptions, suggested facts, stale observations and contradictions. An unresolved milestone names the missing prerequisite, missing evidence, unverified claim, stale evidence or conflict. A conflict asks the user to clarify before the planner offers any draft.

The planner checks stops, competing or ambiguous goals, and time and capacity constraints. A schedule lists the declared deadline and available minutes, the full estimate for unresolved milestones and at most one ready task with a proposed duration. Work beyond that milestone requires new evidence and replanning. Doing nothing and requesting support remain reversible options. All estimates are fixed fixture values. The planner has no executor or calendar.

The host can start the planner at a recorded stage. A stage advance must be adjacent and backed by a recorded approval bound to the exact prior packet and unchanged, current prior-stage observations. An elapsed deadline or a competing priority prevents advancement. Replay at the same time and revision is deterministic, including when observations arrive in a different order. A declaration change needs a higher revision. Evidence or clock changes can replan the same declaration. The session returns changes to milestones, stage, constraints and next action. The 1,024-goal session cache bounds replay history. A new instance trusts the host's recorded state, so durable replay protection depends on a future host.

Each read checks the grant before reading evidence and again before returning. Withdrawn or stale grants return a generic denial. An authorized stop returns a stopped packet and closes the personalization read. No tool or model runs. Unsupported actions such as reaching out, making an investment decision, sending a quote, enrolling a learner or writing product state have no callable port.

### Context and handoff

The context stays local and purpose-scoped. The host can supply it after opt-in. The contract stores an explicit language and pace, declared skills, corrections, evidence references, a current grant and an expiry. The user can set a learning skill and outcome as a statement, leave the original stage-based default in effect, or explicitly clear the learning goal to disable recommendations. The chosen learning skill must serve the current stage to generate a recommendation. A current, verified gap supports a resource, exercise, milestone and feedback prompt. Goal prose is never parsed for identity, preferences or progress. Resource labels in this prototype are English synthetic metadata. There is no training data path.

`exportOwn` returns the authenticated actor's current scoped data. `edit` produces a diff and a proposed revision. A host should apply an explicitly approved edit against the current revision, then advance its live context watermark. The watermark lives outside restorable context and is bound by the authenticated host to the actor and goal. A goal reset, expiry or withdrawal invalidates existing context. Returning a null watermark disables reads after withdrawal, even if a stale backup still exists. Keep the watermark or tombstone when rolling back local data. Host persistence and backup deletion are separate integration work. See the [#280 interface note](https://github.com/AxalNetwork/model/issues/280#issuecomment-8200401781) and [#325](https://github.com/AxalNetwork/model/issues/325).

A sender can prepare a proposal for a named eligible recipient and selected approved gap IDs. It includes those IDs, scope and revision metadata and a digest over the selected observations. The digest binds the reviewed evidence and grants no authority. The preview rechecks both live grants and returns only to the sender. A subsequent preview repeats those checks and rebuilds the exact proposal. Withdrawing consent, changing a selected observation, expiring its evidence, or changing either grant revision invalidates it. A real delivery path would require a separate user action and an atomic authorization boundary at release. The synthetic host exposes no delivery, invitation or assignment capability.

## Development evidence

Run with Node 22:

```sh
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test src/planner/goals/goals.test.ts
```

The 32 fixture rows cover every listed stage and eight cases per persona. Each persona has five feasible plans under fixture constraints, two deferrals and one clarification. Across the four roles, all 64 expected milestones were represented, 48 remained unresolved and all 16 verified citations were retained. All 32 replays matched and no schedule violated the declared constraints. All four completed fixture cases ask for human review. The stage replay sets a 12-second synthetic review interval to exercise time propagation. Actual human review time is unmeasured. [Synthetic goal fixtures](../../fixtures/planner/goals/v1.json)

The five learning comparisons include four alternate stages and one matching static-playbook case. The static examples match the expected skill in 1/5 cases and goal-conditioned recommendations match evidenced skills in 5/5. These authored cases demonstrate the selection rule and its support for the goal. They do not measure user outcomes. A consent withdrawal or gap dismissal requires one proposed edit, including removal from approved handoff facts. Tests assert zero disclosing effects and reject a handoff after withdrawal.

[#311](https://github.com/AxalNetwork/model/issues/311) receives the workflow fixtures and these public fields: `packet.owner.role`, `packet.stage`, `packet.milestones[].state/source/dependsOn`, `packet.unknowns`, `packet.next`, `packet.status`, `packet.review`, and the learning path's `recommendation.source`. Neither the authored answers nor review time are qualification evidence. S06 owns the independent scenario pack, scoring and metrics collection.

Roll back the preferences and scheduling change by reverting its planner commit. Keep a live tombstone for any withdrawn context so a restore cannot enable it again. The session-local plan cache can be discarded once the host has reconciled its recorded revision.
