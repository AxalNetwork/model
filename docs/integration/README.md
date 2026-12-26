# Integration candidate

One branch with every published change, so that it can be tested and reviewed as a whole. It is not approved, and it
replaces no pull request: each one is still reviewed on its own. The code rests on the decisions in
[docs/decisions](../decisions/README.md).

Branch `claude/pensive-babbage-ekdttz-wave5`. The pull request names the exact commit and its results.

## What it contains

Compared by Git ancestry on 26 December 2026 at 12:57 UTC. Later commits of these branches are not in here. "Foundation" is pull request 42. `main` holds only the README.

| Pull request | Head | Stacked on | Arrived through |
| --- | --- | --- | --- |
| 41, 43 to 52, 56, 75 | merged | | 42 and 55 |
| 42 Foundation, planner, coordination, operations | `7649e298eb` | `main` | 70 |
| 53 Runner isolation, sealed packs | `6285217765` | 42 | 70 |
| 54 Gateway and comparison fixes | `a8dd339422` | 42 | 70 |
| 55 Research, retrieval, memory | `27cb9a4879` | 42 | itself |
| 57 Mirror, graph, reader, diagnosis | `60247978b3` | 42 | 70 |
| 58 Cloudflare connector, **not its newest commits** | `3f9c3b3fe2` | 42 | 71 |
| 59 Earlier candidate | `f411797fc9` | 42 | 70 |
| 60 Skipped suites, runner fixes | `8561de78cf` | 53 | 70 |
| 61 Autonomy register | `a645565472` | 42 | 70 |
| 62 Serving, scorecards, specialties | `04fa8eac35` | 54 | 70 |
| 69 Workflows, plans, incidents | `fb06768777` | 57 | itself |
| 70 Measurements and regressions | `3dc23e16b9` | 59 | itself |
| 71, 72, 73 Cloudflare observations, posture, changes | `26f816aa33`, `64772e3b8d`, `2ef9bb8330` | 58 and each other | 74 |
| 74 Cloudflare automation | `c2e4f861ef` | 73 | itself |
| 76 Canonical patch, signed replay | `3fdc537d1d` | 70 | itself |
| 77 Local model list and fallback | `3ec6d5970c` | 76 | itself |
| 78 Memory guard from the frozen pack | `448e0f14bc` | 76, 55 | itself |
| 80 Approved files, signed memory, specialists | `781187e874` | 55 | itself |
| 81 Tool and target choice of clients | `b8632c2cbe` | 77, 58 | itself |
| 82 Index refresh, workflow access, resource incidents | `5f74fbc478` | 69 | itself |
| 83 Register asks the autonomy policy | `efcc8400cc` | this branch | itself |
| 84 Evidence for each specialty | `2115c87485` | 70 | itself |

Every change arrived by
merge, and nothing was cherry-picked, so no change exists twice.

**Left out, 58 after `3f9c3b3fe2`:** the commits up to `a146059998` bring ports, a clean-consumer test, a credential host and
shared rate state (#65, #66, #68), and `policy-2026.12.2`. They conflict with pull request 71, which is stacked on 58: both keep
R2 jurisdictions apart in different forms. Sessions 01 and 04 agree on one form, and Session 05 joins them on its branch.

**Left out, no pull request:** the branch `claude/stoic-babbage-27pop2-blind` (four commits). It holds the labels of two blind diagnosis
sets. Session 06 has to say whether the labels should be public.

## What this branch adds

| Change | Why |
| --- | --- |
| Memory reads its signatures, deciders and rights from the policy engine | The trust interface of #21 had no real implementation |
| Test runs name their tests, and an exit code alone is never evidence | `process.exit(0)` passed a run ([0006](../decisions/0006-portable-contracts-and-test-evidence.md)) |
| The handoff verifies signed replays against the host's own case | It accepted any signed receipt that named the patch |
| `EvidenceProductReader` | The handoff reads product state through the reader of #10 |
| Profile `venture-workflow-analyst` and `ventureAnalysis` | Read only, about the code of a workflow and never about a company |
| `@axalnetwork/engineering-contracts` and `npm run pack` | Another repository needs the contracts without this one |
| `policy-2026.12.1`, a separate autonomy contract that is off | The policy had changed without a new version ([0005](../decisions/0005-policy-versions-and-autonomy.md)) |
| The ownership table in AGENTS.md | `packages/` had no owner |

## How the parts connect

| Seam | Rule | Test |
| --- | --- | --- |
| Policy engine, planner | The planner takes the signed decision itself. The policy engine asks the planner for the current lease | `test/integration/seams.test.ts` |
| Policy engine, broker, ledger | They share one database. Authorizing, holding money and claiming the operation are one commit | `test/integration/crash.test.ts` |
| Planner, worker process | A killed reader is tried again. A killed writer waits for a person, and a recorded change is not made twice | `test/integration/planner-crash.test.ts` |
| Policy engine, everything that acts | One project stop ends approved work in autonomy, Cloudflare changes, connector reads and the handoff, also after a restart | `test/integration/stop.test.ts` |
| Sandbox, handoff | Tests, review and approval name the digest of one `PatchManifest`, which covers the base commit | `src/github/handoff/end-to-end.test.ts` |
| Trial runner, handoff | The host asks for a replay and keeps the case. One challenge serves one packet | `src/github/handoff/replay.test.ts` |
| Trial runner, review, handoff | A review of hidden tests becomes the contract record only when each check passed | `src/runner/test/attest.test.ts` |
| GitHub reader, handoff | A gap, or a main branch that moves while it is read, makes the state incomplete | `src/github/handoff/product.test.ts` |
| Policy engine, memory | A lesson is served only while its signed review and decision stand | `test/integration/knowledge.test.ts` |
| Code graph, retrieval, memory | One graph finds definitions and callers, and tells memory when a symbol changed | `test/integration/knowledge.test.ts` |
| Retrieval, planner, operations | A withdrawn source leaves the answers, the plan and the state | `test/integration/seams.test.ts` |
| Workflow maps, plans, planner profiles | The analyst gets paths, a checked plan and open questions, and a stale trace blocks it | `src/planner/venture.test.ts` |
| Policy engine, connector | Reads need a grant. A D1 schema needs an exact approval too | `packages/cloudflare-connector/` |
| Contracts package, another repository | A clean folder installs the packed file offline and gets the same digests | `test/integration/packages.test.ts` |

There are two ways to isolate code, and they are not interchangeable. `src/sandbox/` is the one for generated
patches. `NamespaceBackend` in `src/runner/` replays the reviewed fixtures.

## Blockers that stay

| Blocker | Why | Who can lift it |
| --- | --- | --- |
| No independent review | Every change was written and checked under one account | A second person |
| One question counts as an accepted refusal | Retrieval refuses `a15` for weak evidence. Session 02 keeps that, and Session 06 names this one question in `RECORDED_REFUSALS`. In return, answers without evidence may be 0, not 1. **A reviewer has to accept this trade** | Sessions 02 and 06 (#9, #23) |
| No generated patch may run in `NamespaceBackend` | Its repair has no independent review, and every machine has to pass the probe itself | An independent reviewer |
| Code next to its test can still deceive it | A complete imitation of the test runner's messages gives a false report. The draft text says so | Accepted risk, needs an owner (#16, #17) |
| Resource observations do not fit | Both sides say `axal.resource-observation/1`. The incident engine refuses 7 of the 10 signals that the Cloudflare side sends. Session 05 has to map seven names | Session 05 (#36) |
| The connector in this branch cannot be packed | It imports `#shared`, `src/tools` and `security`. The newest commits of 58 solve that, and conflict with 71 | Sessions 04 and 05 (#66, #68) |
| No real service was used | GitHub, Cloudflare, models and people are synthetic | Owner decisions |

## Issues

Nothing can be closed today. "Ready for review" means that the code is here, its tests pass and only an independent
review and landing are missing. Whoever reviews decides whether the acceptance criteria are met.

### Ready for review and then closure

| Issue | What is shown | Tests |
| --- | --- | --- |
| #2 Contracts | Exact versions, digests, unknown fields refused, one package for other repositories | `test/`, `src/shared/`, `test/integration/packages.test.ts` |
| #4 Identity | Signed grants and decisions, separated roles, revocation, versioned policies | `security/`, `fixtures/policy/` |
| #7 Mirror | Exact commits, every path classified, unsafe files refused | `src/mirror/` |
| #8 Graph | Symbols, mounts, callers, migrations, and a list of what it could not follow | `src/graph/` |
| #12 Ledger | Holds, metered costs, crash recovery, no negative balance | `src/ledger/`, `test/integration/crash.test.ts` |
| #13 Tool broker | Schema pinning, authorization at use, one effect for one request | `src/tools/` |
| #14 Planner | Bounded plans, one writer, leases, profiles | `src/planner/`, `test/integration/planner-crash.test.ts` |
| #15 Coordination | A decision for each service: all deferred or rejected, except local storage | `src/coordination/`, `docs/cloudflare/` |
| #16 Sandbox | Default deny, escapes refused, named test results | `src/sandbox/`, required in CI |
| #18 Review | Another controller, hidden tests, clean replay, complete checks | `src/review/` |
| #19 Handoff | Live checks before a mock draft, one draft for one issue, all evidence checked at use | `src/github/handoff/` |

### Built, and something other than review is missing

| Issue | Still needs |
| --- | --- |
| #3 Register | Rights decisions by the owner for real sources |
| #5 Evaluation cases | Acceptance of the sealed cases by somebody who did not write them. Until then no memory guard exists for the real pack |
| #6, #11, #24 Hardware, gateway, qualification | Real hardware and models. The adapters have met no real runtime |
| #9 Retrieval | The 98% targets: 89.5% recall and 69.6% citation support on held-out questions. Also the accepted refusal above |
| #10 GitHub reader | A read-only check against the live service |
| #17 Repairs | The product side: StudioOS pull request 11072 is open |
| #20 Diagnosis | A blind score for the current rules, on real failures that a person graded |
| #21, #22 Memory, parallel research | A real admitted lesson, and real research readers. Two readers were only simulated |
| #23 Regressions | Review of the accepted refusal above, and receipts for the final commit |
| #25 Operations | A second operator, recovery targets, the private register |
| #26 Skipped suites | StudioOS pull request 11072, with the case of a suite that throws on Node 22 |
| #27 Workflow traces | Somebody who knows StudioOS has to check the traces |
| #28 Plans | Independent qualification of the specialty. The gateway still refuses it on purpose |
| #29 Incidents | The record for resources without a release exists (`axal.resource-observation/1`). Session 05 has to use its signal names (#36) |
| #30 Autonomy | 50 graded cases for each class, a recovery target |
| #31, #37, #68 Connector use elsewhere | The newest commits of 58, then a second repository and four real clients |
| #32, #65 Credentials | The newest commits of 58, then a real vault and a real verification |
| #33, #66 Inventory | One form for jurisdictions, agreed by Sessions 04 and 05, then live confirmation |
| #34 Changes | A disposable environment. A mock cannot unlock it |
| #35 Posture | Independent labels, and a real zone |
| #36 Telemetry | A real account and an independent verdict |
| #38, #64 Evaluation of clients | Real clients with a frozen denominator |
| #39, #67 Guide | Two operators |
| #40 Automation | 50 independent decisions for each action, real drills and cost, a written activation |
| #63 Live reads | Permission for one scoped live call for each read |
| #1 Programme | All of the above |

## Order of review

A reviewer needs another controller than the author. Review from the bottom up, because each step rests on the one before:

1. **42** (foundation), then `security/` in it first. Decide the licence and the rules for `main` before it lands.
2. **53**, **54**, **57**, **55**. They touch separate folders, so any order works.
3. **60** (on 53), **62** (on 54), **69** (on 57), **61**.
4. **58** (connector), then **71**, **72**, **73**, **74** in this order.
5. **59**, **70**, **76**, **77**, **78**, **80**, **81**, **82**, **83**, **84**, then the pull request of this branch. Here only the seams above are new.

If the reviewer prefers one step, this branch contains all of them. The smaller pull requests stay open until then.
