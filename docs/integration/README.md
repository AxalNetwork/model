# Integration candidate

One branch with every published change, so that it can be tested and reviewed as a whole. It is not
approved, and it replaces no pull request: each one is still reviewed on its own.

Branch `claude/pensive-babbage-ekdttz-candidate`. The pull request names the exact commit and its results.

## What each branch contains

Compared by Git ancestry on 25 December 2026. "Foundation" is pull request 42 at `7649e298eb`, "evidence" is
the older integration branch at `313c44bc5a`.

| Pull request | Head | Foundation | Evidence | Candidate |
| --- | --- | --- | --- | --- |
| 41, 43, 44, 45, 46, 47, 49, 52, 56 | merged | Yes | Yes | Yes |
| 48, 50, 51 Retrieval, memory, research | in 55 | No | Yes | Yes |
| 53 Runner isolation, sealed packs | `6285217765` | No | Content only | Yes |
| 54 Gateway and comparison fixes | `a8dd339422` | No | Content only | Yes |
| 55 Brings in 48, 50 and 51 | `eea1feb437` | No | Content only | Yes |
| 57 Mirror, graph, reader, diagnosis fixes | `60247978b3` | No | Content only | Yes |

"Content only" means that the branch lacks the last merge commit, which adds no change. Everything arrived by
merge. Nothing was cherry-picked, so no change exists twice.

## How the parts connect

| Seam | Rule | Test |
| --- | --- | --- |
| Policy engine, planner | The planner takes the signed decision itself. The policy engine asks the planner for the current lease | `test/integration/seams.test.ts` |
| Policy engine, broker, ledger | They share one database. Authorizing, holding money and claiming the operation are one commit | `test/integration/crash.test.ts` |
| Planner, worker process | A killed reader is tried again. A killed writer waits for a person, and a recorded change is not made twice | `test/integration/planner-crash.test.ts` |
| Gateway, ledger | A model call replaces its hold with a metered reservation before the model runs | `src/inference/` |
| Sandbox, handoff | Tests, review and approval name the digest of one `PatchManifest`, which covers the base commit | `src/github/handoff/end-to-end.test.ts` |
| Review, handoff | The review cites only receipts of the packet, and its named author holds the `write` role | `src/github/handoff/handoff.test.ts` |
| Retrieval, planner, operations | A withdrawn source leaves the answers, the plan and the state | `test/integration/seams.test.ts` |
| Code graph, retrieval, memory | One graph finds definitions and callers, and tells memory when a symbol changed | `test/integration/knowledge.test.ts` |
| Policy engine, memory | A lesson is served only while its signed review and decision stand | `test/integration/knowledge.test.ts` |
| GitHub reader, diagnosis | Stored records are enough for a diagnosis. An incomplete read is inconclusive | `test/integration/knowledge.test.ts` |

There are two ways to isolate code, and they are not interchangeable. `src/sandbox/` is the one for generated
patches. `NamespaceBackend` in `src/runner/` replays the reviewed fixtures.

## Blockers that stay

| Blocker | Why | Who can lift it |
| --- | --- | --- |
| No generated patch may run in `NamespaceBackend` | The repair in pull request 53 has no independent review. Its probe holds on the GitHub runner since 25 December 2026, but every other machine has to pass it too. No module supplies the authorizer that untrusted code needs, so it is refused | An independent reviewer |
| A trial receipt of `src/runner/` does not fit the handoff | It names the digest of a `ChangeSet`, and the handoff needs the digest of a `PatchManifest`. It is refused. Receipts of the sandbox fit | Session 05 (#17) |
| Code under test chooses its own exit code | `process.exit(0)` passes a run. The draft text says so, and the reviewer must read the tests | Accepted risk, needs an owner (#16) |
| Real GitHub drafts | Only a mock publisher exists. `reconcile` cannot see that another process is still sending | Needs a separate design and approval (#19) |
| Remote coordination | Its decisions are denied by policy | Programme owner (#15) |

## Issues

Nothing can be closed yet: no pull request has an independent review and nothing is in `main`.
"Ready for review" means that its code is here and its tests pass. Whoever reviews decides whether the
acceptance criteria are met.

| Issue | State | Still needs, besides review and landing |
| --- | --- | --- |
| #2 Contracts | Ready for review | A licence and rules for `main` are separate owner decisions |
| #4 Identity | Ready for review | Real principals and keys |
| #13 Tool broker | Ready for review | Nothing for the mock scope |
| #14 Planner | Ready for review | Nothing for the synthetic scope |
| #15 Coordination | Ready for review | Nothing. Every remote service is deferred or rejected |
| #16 Sandbox | Ready for review | An owner for the exit code risk |
| #19 Handoff | Ready for review | Nothing for the mock scope |
| #25 Operations | Not complete | A second operator, recovery targets, the private register |
| #7, #8, #10 Mirror, graph, reader | Ready for review | A check of #10 against the live service, read only |
| #9, #21, #22 Research, memory | Ready for review | Real sources with reviewed rights |
| #12 Ledger | Ready for review | Real rates |
| #18, #23 Review, regressions | Ready for review | A reviewer with another controller |
| #17 Repairs | Not complete | The receipt format above |
| #20 Diagnosis | Not complete | A new blind set |
| #3 Register | Not complete | Rights decisions by the owner |
| #5 Evaluation cases | Not complete | Acceptance of the sealed cases by somebody else |
| #6, #11, #24 Hardware, models | Not complete | Real hardware and models |
| #31, #32, #33, #37, #38, #39 Cloudflare connector | Not in this candidate | Interfaces only so far, in pull request 58 |
| #26 to #30, #34 to #36, #40 | Not in this candidate | No published work found |
| #1 Programme | Open | All of the above |
