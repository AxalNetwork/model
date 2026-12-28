# What works, what needs something, and what is off

Generated from [capabilities.json](capabilities.json) by `npm run doctor -- capabilities --write`. Do not edit it by hand.

As of 2026-12-27. "Works" means that its tests pass on synthetic data. It does not mean that somebody independent has accepted it:
nobody has yet. This page grants nothing.

## Works now, offline

| Capability | Try it | Limit | See |
| --- | --- | --- | --- |
| Check, seal and compare records of the shared contracts | `npm run fixtures` | The version is a draft until somebody accepts it | [packages.test.ts](../../test/integration/packages.test.ts) |
| Answer engineering questions about one pinned commit, with sources | `npm run ask -- example --dir ~/axal-ask-example` | Tried on an invented product. For StudioOS you build the snapshot, the index and the rights yourself | [ask-studioos.test.ts](../../test/integration/ask-studioos.test.ts) |
| Mirror a repository, build its code graph and trace a request | `node src/planning/spec/cli.ts replay feature` | Only a fetch of a real repository needs the network | [map.test.ts](../../src/workflows/map/test/map.test.ts) |
| Explain a failed CI run from saved evidence | `node src/diagnosis/evaluate.ts --cases fixtures/diagnosis/blind-6` | The score for the current rules comes from the same account that wrote them | [diagnosis.test.ts](../../src/diagnosis/test/diagnosis.test.ts) |
| Plan steps with one writer, leases, budgets and an emergency stop | `npm run ops -- init` | No model writes plans. The planner cannot stop a process that ignores its lease | [engine.test.ts](../../src/planner/engine.test.ts) |
| Halt, back up, restore and withdraw, and rehearse all of it | `npm run drills -- --operator you` | Synthetic data. No recovery target is approved | [drills.test.ts](../../drills/drills.test.ts) |
| Compare the rules on main with what they should be | `npm run main-policy -- compare --evidence fixtures/main-policy/2026-12-27.json` | It reads saved evidence. It changes no setting | [main-policy.test.ts](../../test/scripts/main-policy.test.ts) |
| Read Cloudflare configuration through typed, checked operations, against a mock | `python3 packages/cloudflare-connector/examples/stdio_client.py` | Every answer is invented | [package.test.ts](../../packages/cloudflare-connector/testing/package.test.ts) |

## Needs something first

| Capability | Needs | Limit | See |
| --- | --- | --- | --- |
| Run a test in a disposable, isolated workspace | Linux on x64 and root. The isolation probe must pass on the machine that runs it | Only reviewed code, until somebody independent accepts the isolation (#16) | [isolation.test.ts](../../src/sandbox/isolation.test.ts) |
| Read live pull requests, checks and rules | Network and a read-only GitHub token | Never writes | [verdict.test.ts](../../src/github/read/test/verdict.test.ts) |
| Read a real Cloudflare account | Permission of the owner for each scoped call, and a read-only credential in a vault | Never tried against a real account | [qualification-matrix.md](../../packages/cloudflare-connector/docs/qualification-matrix.md) |
| Search private research with citations | Approved private files outside Git, and a rights decision for each use by a second person | The search is below its target on held-out questions (#9) | [RUNBOOK.md](../intake/RUNBOOK.md) |
| Run a local model behind the gateway | A machine with enough memory, a runtime, downloaded weights, and a decision that pins them | No model is approved. The adapters have met no real runtime | [README.md](../hardware/README.md) |
| Measure a local model for the first time | A computer, the model files, two signed decisions, a grader and a reviewer. `npm run first-run:rehearse` shows it with a scripted model | A measurement that qualifies nothing. Nobody watches the runtime yet | [first-run.md](first-run.md) |
| Sign off recovery | A second operator, and recovery targets from the owner | Two records on one commit are required | [verification.md](verification.md) |

## Off on purpose

| Capability | Who can change that | Limit | See |
| --- | --- | --- | --- |
| Send text to a hosted model | Programme owner | Nothing leaves the machine | [decisions.md](decisions.md) |
| Create a real pull request in StudioOS | A person, each time | The only publisher is a mock | [publisher.ts](../../src/github/handoff/publisher.ts) |
| Act without a person | Programme owner | The schema allows no other value | [autonomy.v1.json](../../security/autonomy.v1.json) |
| Run code that a model wrote | An independent reviewer of the isolation | Allowed only after #16 is accepted | [REVIEW.md](../integration/REVIEW.md) |
| Change something in Cloudflare | Programme owner | Only a mock can be changed | [plans.md](../../packages/cloudflare-connector/docs/plans.md) |
| Exchange task records through a remote service | Programme owner | Every service is deferred or rejected, except local storage | [README.md](../cloudflare/README.md) |
| Train or tune a model | Programme owner | After #24, with its own approval | [decisions.md](decisions.md) |
