# Shared role-goal evaluation interface

Specialist suites import the public port at [eval/specialty/role-goal/index.ts](../specialty/role-goal/index.ts). Each specialist owns its scenario content, expected alternatives and evidence relationships. Reuse the shared rubric, trial schema and report when the output fits this structured format. Keep a domain-specific metric alongside that report when the domain needs a separate oracle. The shared port never imports a specialist implementation.

1. Author a `RoleGoalCase` with typed sources, unavailable evidence, roles, deadline and allowed draft actions. Group related entities, source families and solution shapes before creating the split.
2. Run `candidateInput(case)` in the fixture host. Pass only that object to a scripted candidate. A planner adapter can map its result into `Submission`, keeping claims, citations, proposed actions, unknowns and confidence distinct. Do not use the labels to fill missing output. An unmapped field remains missing or causes an invalid trial.
3. Attach the trusted observation and optional review after execution. Keep candidate assertions distinct from the evaluator's scope, permission and effect observations. Record failed and abstained attempts in their planned slots.
4. Call `scoreRoleGoals` on a public development pack and the original planned repeat count. It returns role, stage and family results, with no case text, gold or raw submission. Use the per-case critical observations to discuss future #313 gate mappings.

The [rehearsal and custody guide](../specialty/role-goal/README.md) defines these terms and lists what must be agreed before sealed evaluation. Specialist modules must keep public and scripted results out of the qualification registry.
