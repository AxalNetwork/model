# Review packets

For somebody who did not write this code and does not share an account with its author. Each packet lists what an issue
asks for, what shows it, and where to look for faults. **No independent review has been recorded for any of them.** Only one
that says "accepted" lets the issue be closed.

## How to review

1. Take one exact commit of `main` and write it down. A verdict counts only for that commit.
2. Install and run everything. It needs the network once, for `npm ci`.

```bash
npm ci
```

```bash
npm run check
```

3. Run the isolation tests as root, on the machine that will run the sandbox. Without root they are only skipped.

```bash
sudo env "PATH=$PATH" AXAL_REQUIRE_SANDBOX=1 node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test "src/sandbox/**/*.test.ts" "src/github/handoff/**/*.test.ts" "src/runner/**/*.test.ts"
```

4. For each packet: read the code, change it so that one claim becomes false, and check that a test fails.
5. Try the questions under "Look for". They are where the author sees the most risk.
6. Write the verdict on the issue, with this form:

```text
Commit:
Machine, system, Node version:
Commands and results, with skipped tests:
Findings, each with a way to repeat it:
Verdict: accepted / changes needed / not decided
I did not write this code, and I do not share an account with its author: yes / no
```

## #2 Contracts

**Read:** `packages/engineering-contracts/`, `contracts/`, `docs/contracts/`

| Asked for | Shown by |
| --- | --- |
| Six types, each valid, missing a field, wrong project, tampered, future version | "each kind has the five required examples", "every published fixture gets its recorded verdict" |
| Two clean runs with the same digests | `npm run fixtures` prints the digest of all fixtures. "sealing is deterministic and does not depend on key order" |
| No network | "tests cannot reach the network from this process", and CI repeats all tests without a network interface |
| Usable elsewhere | "another folder installs the packed file and gets the same records, digests and refusals" |

**Look for:** two values that differ and have the same canonical form. A record that validates and means something else than its schema says.

**Limits:** the version is a draft until somebody accepts it. There is no licence.

## #4 Identity and permissions

**Read:** `security/`, starting with `AUTHORIZATION.md` and `engine.ts`

| Asked for | Shown by |
| --- | --- |
| Expired, stale, wrong repository, poisoned output, budget, valid read | `fixtures/policy/v1/vectors.json`, checked by `security/vectors.test.ts` |
| Revoked | "revoking the decision, its signer, the agent or the project stops the next step, and only new approvals count again". After a restore: "a restore gives back nothing that was withdrawn after the snapshot" |
| Forged receipt | "receipts are redacted, chained and signed" |
| Denied before any effect, with a redacted receipt | "a call that is not allowed stops before transport, with a receipt or an audit entry" |
| Every threat has an owner and a drill | "every threat has a control, a detection, a residual risk, owners, a drill and existing tests" |

**Look for:** a check that runs only once although time passes afterwards. A code path that acts without `authorize` or `recheck`.

**Limits:** keys and people are synthetic. Whoever can write to the database file can add a revocation or remove the triggers, and only the signed log shows it.

## #13 Tool broker

**Read:** `src/tools/`

| Asked for | Shown by |
| --- | --- |
| Changed schema, redirect, oversized answer, injected text | "an answer that breaks the rules is refused and none of it comes back", "drift in one word of a schema is found, and so is a second tool with the same name" |
| Disconnected sponsor, expired consent | "a token that expires between two calls is noticed", "authority that ends while the broker waits stops the call before it is sent", "authority that ends while the vault answers stops the call before it is sent" |
| Duplicate request | "two identical calls at the same time cause one effect" |
| Timeout | "a timeout ends the wait even if the server never answers, and a read is retried within its limit" |
| An unclear write waits for a person | "a write with no clear answer is quarantined until a person says what happened", "an approval that settled one attempt cannot settle the next" |
| Output gives no authority | "source code may talk about instructions: it is flagged, framed and still only data" |
| Only what was sent is billed | "an attempt that never reached the tool is not billed" |

**Look for:** an effect that can happen twice. Money that stays held or comes back twice after a crash.

**Limits:** every server is a local mock. The search for injected text is a heuristic.

## #14 Planner

**Read:** `src/planner/`, `profiles/`

| Asked for | Shown by |
| --- | --- |
| Cyclic graph | "ordering is deterministic and names a cycle", "invalid graphs are refused with reasons" |
| Duplicate request | "duplicate requests change nothing, and a reused id is refused" |
| Two writers, expired lease, 100 attempts | "100 interleaved lease attempts over two connections: only the current fence can write", "a lease holds until the exact millisecond it expires" |
| Stale resume | "a lost writer is unknown until a newer decision settles it, and its old lease stays dead" |
| Author as reviewer | "separation of duties is structural" |
| Child budget | "children cannot outspend the task or their profile", "budgets stop a step, and an unknown charge counts in full" |
| Cancellation | "cancellation is final, and a running writer needs reconciliation" |
| Sources, tests, cost and reviewer in each plan | "an accepted plan has sources, tests, cost, rollback and a distinct reviewer" |
| A revoked approval stays revoked | "a revoked decision does not let the last review complete the change", "a denied plan does not write again, or can at least still finish", "an approval from before a halt is void, also in the same millisecond" |
| One damaged plan | "one damaged plan does not stop the writers of every other plan" |

**Look for:** a way to start a step without a current decision. Two paths that name the same file.

**Limits:** no model writes plans yet. The planner cannot stop a process that ignores its lease.

## #15 Coordination

**Read:** `src/coordination/`, `docs/cloudflare/`, `contracts/coordination/`

| Asked for | Shown by |
| --- | --- |
| Stale authority | "stale authority is refused on both sides", "replay cannot revive authority that ended" |
| Duplicates and wrong order | "duplicated and reordered messages end in the right state, applied once" |
| Outage | "an outage loses nothing, waits longer each time, and keeps the order" |
| Retention | "expired and revoked receipts are unreadable at once and deleted when the lock ends", "a receipt revoked while its bytes are on the way is not returned" |
| Namespaces | "namespaces do not mix" |
| A verdict, evidence and owner for each service | "every service in the decision table has one verdict, evidence and an owner" |
| Works with everything off | "planning completes with every remote service off, and nothing is sent" |
| No source, prompt or customer data leaves | "no contract has a field that could hold free text" |

**Look for:** a field in `contracts/coordination/` that could carry private text. A verdict whose reason is out of date.

**Limits:** no real service was used. The owner has to confirm the verdicts.

## #16 Sandbox

**Read:** `sandbox/`, `src/sandbox/`

| Asked for | Shown by |
| --- | --- |
| Forbidden path, link, network, other jobs | "every boundary of the guest holds on this machine", "a link planted in the workspace is never followed", "a job cannot see another job, the host or the network" |
| Expired lease | "expired and revoked authority closes the workspace", "a newer lease closes the older workspace, and the old writer is locked out" |
| Missing dependency | "approved dependencies are there and read-only; others are not" |
| Limits | "resource limits end a job with their own codes" |
| Crash and orphans | "after the executor is killed, recovery removes its processes and folders" |
| Twenty jobs leave nothing | "twenty repeated jobs leave no workspace and no process" |
| Cancellation | "cancellation and lost authority stop a running job" |
| An exit code is no evidence | "an exit code is no evidence: each expected test must report a pass, once, from a file that ended" |
| Hostile code cannot pass by deceiving its own test | "code that switches off its own test passes that test, and the judge still refuses it", "the expected answers never enter the guest, and what the guest saw does not come back", "a Worker is judged by what it answers to requests", "what the guest is given holds no expected answer and no name" |
| Two judges agree | "both judges give the same outcome for each question about the base, the repair and a change that breaks the module", "both judges refuse the same questions that could not judge anything", "a stale, partial or failed record is never a pass, whatever the exit code was" |
| What is stored is what was signed | "what is stored is what was signed, also when the caller changes its own copy meanwhile" |
| A failed cleanup is safe | "a workspace that is stuck keeps its host user, so no other job can get it" |

**Look for:** an escape. A wrong answer that the judge accepts. A thread of the judge that changes the answer to another question. This is the one packet where a careful reading is not enough: attack it on the machine that will run it. Compare the limitations in `sandbox/README.md` with what you find.

**Limits:** the kernel is shared with the host. Tested on Linux x64 only. A test that runs beside hostile code can be deceived, which is why the judge exists. It knows only the cases it was given. **No generated code may run before this review accepts the isolation.**

## #19 Handoff

**Read:** `src/github/handoff/`

| Asked for | Shown by |
| --- | --- |
| Missing check, wrong source, queued run | "required checks match by name, app and commit, and the newest run decides" |
| Moved main, prior draft, changed policy | "changed branch rules or policy need a new packet", "other work, claims and the state of main are seen", "another packet for the same issue is a duplicate, whatever changed in it" |
| Expired grant | "approvals: missing, expired, revoked, for another packet, or from the wrong principal" |
| Another head or base than the tested one | "receipts must be signed by a runner, passed, recent and about this change", "all receipts of a packet are about one tree on one base" |
| Duplicate handoff | "two publications at the same time create one draft", "nobody releases a claim while its draft is being created", "one valid packet yields one mock draft, and a replay yields the same identifier" |
| One repair while main is red | "our own repair of main is the one allowed repair, until its pull request is seen closed" |
| What a person reads is what was approved | "a title stays as it was approved, and an entity cannot hide a mention or a closed issue" |
| No other power | "there is no way to merge, queue, push to main, deploy or dispatch" |

**Look for:** a difference between what a person approves and what the draft contains. A second draft for one issue.

**Limits:** the publisher is a mock, and nothing was created on GitHub. A change of only the executable bit is refused, although the sandbox can produce one.

## #25 Operations

Not ready to close, whatever a review says. It needs a second operator, who follows
[verification.md](../operations/verification.md), and recovery targets from the owner.

**Read:** `src/operations/`, `drills/`, `docs/operations/`

| Asked for | Shown by |
| --- | --- |
| Clean install, missing backup, revoked source, interrupted restore, stale model, no network, old leases | One drill each in `drills/manifest.json` |
| Two records and targets, or no signoff | "signoff needs two operators, one manifest, one commit, clean trees and approved targets that were met" |
| Nothing withdrawn comes back | "after a restore every model needs a new decision, because the snapshot cannot know a later withdrawal", "a rollback never returns files that an earlier rollback rejected" |

**Look for:** a step in the guide that you cannot follow without asking. Anything that comes back after a restore and should not.

**Limits:** synthetic data, one machine. The first record was made on an older commit, so both operators have to run the drills on the same new one.
