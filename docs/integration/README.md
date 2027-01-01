# Integration record

How the parts of this repository came together, how they connect, and what is still missing. The code rests on the
decisions in [docs/decisions](../decisions/README.md).

**Open now:** [what a person can review next](STACK.md), and [how the open pull requests are joined and tested](STACKS.md).
The [engineering session matrix](SESSION-MATRIX.md) records the current pinned baseline, assigned issues and unresolved handoffs.

**Landed:** pull request 79 went into 42, and the project owner merged 42 into `main` on 26 December 2026 as `7cb4aa7cc8`.
That commit has the same files as `2abc89ec1a`, the last commit tested in 79. **Landing is not an independent review.
None is recorded for any of these pull requests.**

The next wave was merged on 27 December 2026. From Session 01: 106 (a claim lasts as long as its publisher), 107 (repeatable
packages), 108 (a judge outside the sandbox), 109 ([review packets](REVIEW.md)), 110 (a restored backup gives no withdrawn authority
back), 113 (rights are checked again after the wait for a credential), 122 (CI requires isolation for all runner tests) and
127 (the judge can ask a Worker, a page or a database through a small program). From the others: 105, 111, 114, 116, 117, 124 and 126.

**Open from Session 01 since then, not merged and not reviewed:** 142 (operator status that changes nothing), 148 (what `main` should
require, and what it requires today: nothing), 155 (questions with cited answers, offline), 162 (both judges agree, and repairs in the
sandbox and the handoff), 168 (repairs in planning, billing, recovery and coordination), and the pull request of this text
(`npm run doctor` and the list of [capabilities](../operations/capabilities.md)).

## What it contains

"Foundation" is pull request 42. A head is the last commit that was compared, and later commits of 80, 87 and 88 came in too.

| Pull request | Head | Stacked on | Arrived through |
| --- | --- | --- | --- |
| 41, 43 to 52, 56, 75 | merged | | 42 and 55 |
| 42 Foundation, planner, coordination, operations | `7649e298eb` | `main` | 70 |
| 53 Runner isolation, sealed packs | `6285217765` | 42 | 70 |
| 54 Gateway and comparison fixes | `a8dd339422` | 42 | 70 |
| 55 Research, retrieval, memory | `27cb9a4879` | 42 | itself |
| 57 Mirror, graph, reader, diagnosis | `60247978b3` | 42 | 70 |
| 58 Cloudflare connector | `a146059998` | 42 | itself, and the joined stack |
| 59 Earlier candidate | `f411797fc9` | 42 | 70 |
| 60 Skipped suites, runner fixes | `8561de78cf` | 53 | 70 |
| 61 Autonomy register | `a645565472` | 42 | 70 |
| 62 Serving, scorecards, specialties | `04fa8eac35` | 54 | 70 |
| 69 Workflows, plans, incidents | `fb06768777` | 57 | itself |
| 70 Measurements and regressions | `3dc23e16b9` | 59 | itself |
| 71, 72, 73 Cloudflare observations, posture, changes | `351d5c0536`, `c33b4ed3c2`, `934c499c78` | 58 and each other | the joined stack |
| 74 Cloudflare automation | `be3790cec3` | 73 | the joined stack `fa0e155e8f` |
| 76 Canonical patch, signed replay | `3fdc537d1d` | 70 | itself |
| 77 Local model list and fallback | `dfd5ae9656` | 76 | itself |
| 78 Memory guard from the frozen pack | `448e0f14bc` | 76, 55 | itself |
| 80 Approved files, signed memory, specialists | `2e1cb6a95c` | 55 | itself |
| 81 Tool and target choice of clients | `b8632c2cbe` | 77, 58 | itself |
| 82 Index refresh, workflow access, resource incidents | `084a673c81` | 69 | itself |
| 83 Register asks the autonomy policy | `efcc8400cc` | 79 | itself |
| 84 Evidence for each specialty | `c780f21604` | 70 | itself |
| 85 Holdout answers beside the sealed pack | `97ddc01fe8` | 79 | itself |
| 86 The same questions, version 2, for 39 tools | `a6af46df13` | 79 | itself |

Every change arrived by
merge, and nothing was cherry-picked, so no change exists twice.

**Left out, no pull request:** the branch `claude/stoic-babbage-27pop2-blind` (four commits). It holds the labels of two blind diagnosis
sets. Session 06 has to say whether the labels should be public.

## What pull request 79 added

| Change | Why |
| --- | --- |
| Memory reads its signatures, deciders and rights from the policy engine | The trust interface of #21 had no real implementation |
| Test runs name their tests, and an exit code alone is never evidence | `process.exit(0)` passed a run ([0006](../decisions/0006-portable-contracts-and-test-evidence.md)) |
| The handoff verifies signed replays against the host's own case | It accepted any signed receipt that named the patch |
| `EvidenceProductReader` | The handoff reads product state through the reader of #10 |
| Profile `venture-workflow-analyst` and `ventureAnalysis` | Read only, about the code of a workflow and never about a company |
| `@axalnetwork/engineering-contracts` and `npm run pack` | Another repository needs the contracts without this one |
| `policy-2026.12.1` and, from Session 04, `policy-2026.12.2`, a separate autonomy contract that is off | The policy had changed without a new version ([0005](../decisions/0005-policy-versions-and-autonomy.md)) |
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
| One question counts as an accepted refusal | Retrieval refuses `a15` for weak evidence. Session 02 keeps that, and Session 06 names this one question in `RECORDED_REFUSALS`. In return, answers without evidence may be 0, not 1. The project owner accepted this one exception on 27 December 2026 (#23). It covers no other refusal | Settled |
| No generated patch may run in `NamespaceBackend` | Its repair has no independent review, and every machine has to pass the probe itself | An independent reviewer |
| Code next to its test can still deceive it | A complete imitation of the test runner's messages gives a false report. Two judges now keep the right answers outside that process: `src/runner/judge.ts` for a trial, `src/sandbox/judge.ts` before a handoff ([0007](../decisions/0007-judge-outside-the-guest.md)). They know only the cases they were given | An independent review, and cases for real issues by somebody who does not write the change (#16, #26) |
| No real service was used | GitHub, Cloudflare, models and people are synthetic | Owner decisions |

## Issues

"Ready for review" means that the code is in `main`, its tests pass and only an independent review is missing. Whoever reviews decides whether the acceptance criteria are met.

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
| #17 Repairs | Cases for real issues, written by somebody who does not write the change |
| #20 Diagnosis | A blind score for the current rules, on real failures that a person graded |
| #21, #22 Memory, parallel research | A real admitted lesson, and real research readers. Two readers were only simulated |
| #23 Regressions | Receipts for the commit in `main` |
| #25 Operations | A second operator, recovery targets, the private register |
| #26 Skipped suites | StudioOS pull request 11072 is merged, but the product's check still ignores a failed row when the exit code is 0. Only StudioOS can change that. Here, both judges are in `main` and need an independent review |
| #27 Workflow traces | Somebody who knows StudioOS has to check the traces |
| #28 Plans | Independent qualification of the specialty. The gateway still refuses it on purpose |
| #29 Incidents | The record for resources without a release exists (`axal.resource-observation/1`). The Cloudflare readings now pass the real engine on the mock. A real incident is missing |
| #30 Autonomy | 50 graded cases for each class, a recovery target |
| #31, #37, #68 Connector use elsewhere | A second repository and four real clients |
| #32, #65 Credentials | A real vault and a real verification |
| #33, #66 Inventory | Live confirmation |
| #34 Changes | A disposable environment. A mock cannot unlock it |
| #35 Posture | Independent labels, and a real zone |
| #36 Telemetry | A real account and an independent verdict |
| #38, #64 Evaluation of clients | Real clients with a frozen denominator |
| #39, #67 Guide | Two operators |
| #40 Automation | 50 independent decisions for each action, real drills and cost, a written activation |
| #63 Live reads | Permission for one scoped live call for each read |
| #1 Programme | All of the above |

The parts also run together on one invented question: see the [rehearsal](REHEARSAL.md).

## Order of review

The code is in `main`, so a review now reads folders and not pull requests. The reviewer needs another controller than the
author. Start at the bottom, because each step rests on the one before:

1. `security/`, `src/shared/`, `packages/engineering-contracts/`
2. `src/sandbox/`, `src/runner/`, `src/tools/`, `src/ledger/`
3. `src/planner/`, `src/coordination/`, `src/operations/`
4. `src/mirror/`, `src/graph/`, `src/github/`, `src/review/`
5. `src/retrieval/`, `src/memory/`, `src/research/`, `src/inference/`, `eval/`
6. `packages/cloudflare-connector/`, `src/incidents/`, `src/autonomy/`

Report a finding on the issue of the part. The table in [AGENTS.md](../../AGENTS.md) names its owner.
