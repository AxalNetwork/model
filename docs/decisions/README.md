# Architecture decisions

| ADR | Decision | Status |
| --- | --- | --- |
| [0001](0001-authority-split.md) | Engineering authority is separate from StudioOS, and evidence is not permission | Proposed |
| [0002](0002-evidence-states.md) | Every claim has one of eight evidence states | Proposed |
| [0003](0003-runtime-and-tooling.md) | Node.js 22, TypeScript without a build, SQLite, optional Python | Proposed |
| [0004](0004-contract-versioning.md) | Contracts have exact versions, and unknown versions are refused | Proposed |
| [0005](0005-policy-versions-and-autonomy.md) | A changed policy gets a new version, and autonomy has a contract of its own that is off | Proposed |
| [0006](0006-portable-contracts-and-test-evidence.md) | Shared contracts are a private package, and named tests replace exit codes as evidence | Proposed |
| [0007](0007-judge-outside-the-guest.md) | A handoff needs a judge that the code under test cannot reach | Proposed |
| [0008](0008-rules-for-main.md) | `main` gets a ruleset in two steps, and only the owner applies it | Proposed |
| [0010](0010-venture-goal-planning.md) | Venture goals and user-controlled context use a scoped synthetic planner | Proposed |

A proposed decision becomes accepted when someone other than its author approves the PR that contains it.
To replace one, add a new ADR that says what it supersedes.
