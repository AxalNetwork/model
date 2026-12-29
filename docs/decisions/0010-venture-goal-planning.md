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

### Decisions and replanning

The trusted host supplies the user's declaration, including hypothesis, success measure, time budget, deadline and ambiguity state. It supplies evidence with a scope, source ID, revision, digest and grant revision. Trust in digests and evidence states comes from the host. A digest is useful for detecting a changed packet and conveys no authority by itself.

Every stage has an evidence dependency. Only an authorized, verified observation can satisfy it. The planner reports unresolved evidence explicitly. It first checks stop, ambiguity, available time and capacity, then proposes a draft action or asks for review. Each packet offers doing nothing or seeking support. Estimates are fixed fixture values and express minutes of work needed under the declared constraints.

The host can start the planner at a recorded stage. After that, a stage advance must be adjacent and backed by a recorded approval bound to the exact prior packet and unchanged prior-stage milestone evidence. Replay at the same time and revision is deterministic. A declaration change needs a higher revision. Evidence or clock changes can replan the same declaration. The session returns changes to milestones, stage, constraints and next action. The 1,024-goal session cache bounds replay history. A new instance trusts the host's recorded state, so durable replay protection depends on a future host.

Each read checks the grant before reading evidence and again before returning. Withdrawn or stale grants return a generic denial. An authorized stop returns a stopped packet and closes the personalization read. No tool or model runs. Unsupported actions such as reaching out, making an investment decision, sending a quote, enrolling a learner or writing product state have no callable port.

### Context and handoff

The context stays local and purpose-scoped. The host can supply it after opt-in. The contract stores an explicit language and pace, declared skills, corrections, evidence references, a current grant and an expiry. A relevant verified gap supports a resource, exercise, milestone and feedback prompt. Suggested or unknown gaps cannot drive a recommendation. Goal prose is never parsed for identity, preferences or progress. Resource labels in this prototype are English synthetic metadata. There is no training data path.

`exportOwn` returns the authenticated actor's current scoped data. `edit` produces a diff and a proposed revision. A host should apply an explicitly approved edit against the current revision, then advance its live context watermark. The watermark lives outside restorable context and is bound by the authenticated host to the actor and goal. A goal reset, expiry or withdrawal invalidates existing context. Returning a null watermark disables reads after withdrawal, even if a stale backup still exists. Keep the watermark or tombstone when rolling back local data. Host persistence and backup deletion are separate integration work. See the [#280 interface note](https://github.com/AxalNetwork/model/issues/280#issuecomment-8200401781) and [#325](https://github.com/AxalNetwork/model/issues/325).

A sender can prepare a proposal for a named eligible recipient and selected approved gap IDs. It includes those IDs and scope/revision metadata. It carries no goal prose, preferences, gap text or artifact content. Preview checks the sender and resolves the recipient's current grant. A subsequent preview repeats those checks and validates the whole proposal. Removing consent or changing either grant invalidates it. The preview returns only to the sender. A real delivery path would require an authenticated recipient check at release and a separate user action. No contact, invitation, assignment or sharing occurs here.

## Development evidence

Run with Node 22:

```sh
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test src/planner/goals/goals.test.ts
```

[The 32 fixture rows](../../fixtures/planner/goals/v1.json) cover every listed stage and eight cases per persona. Each persona has five feasible proposals under fixture constraints, two deferrals and one clarification. Twelve milestones remain unresolved per persona, including five blocked by a missing prerequisite. All four completed fixture cases ask for human review. The stage replay sets a 12-second synthetic review interval to exercise time propagation. Actual human review time is unmeasured.

The five learning comparisons include four alternate stages and one matching static-playbook case. The static examples match the expected skill in 1/5 cases and goal-conditioned recommendations match evidenced skills in 5/5. These authored cases demonstrate the selection rule and its support for the goal. They do not measure user outcomes. A consent withdrawal or gap dismissal requires one proposed edit, including removal from approved handoff facts. Tests assert zero disclosing effects and reject a handoff after withdrawal.

[#311](https://github.com/AxalNetwork/model/issues/311) receives the workflow fixtures and these public fields: `packet.owner.role`, `packet.stage`, `packet.milestones[].state/source/dependsOn`, `packet.unknowns`, `packet.next`, `packet.status`, `packet.review`, and the learning path's `recommendation.source`. Neither the authored answers nor review time are qualification evidence. S06 owns the independent scenario pack, scoring and metrics collection.
