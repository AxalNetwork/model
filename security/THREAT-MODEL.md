# Threat model

What can go wrong in this system, what stops it, and what remains. [`threats.v1.json`](threats.v1.json) holds
the same register with the exact tests of each control. A test checks that they exist and that this page
matches. [AUTHORIZATION.md](AUTHORIZATION.md) has the rules themselves.

- **tested**: tests here exercise the control and pass on synthetic data.
- **partial**: part of the control, or of the risk, is outside what was tested. The residual risk says which.

No independent person has reviewed any of this yet. No drill has run on a production system.

## Assets

| Asset | Worst case | Owner |
| --- | --- | --- |
| StudioOS main, production and customer data | A change or leak that nobody approved | Repository owner |
| Signing keys and connection tokens | Somebody acts as another principal | S04, repository owner |
| Private research | It appears in a prompt, patch or public text without the right to use it | S02 |
| Sealed evaluations | A model learns the answers | S05 |
| Receipts, reviews and the audit log | A false result looks proven | S04, S05 |
| The machine and the budget | It is used up or taken over | S06, S01 |

## Actors and trust

| Actor | Trusted for | Never trusted for |
| --- | --- | --- |
| Repository owner and approvers | Signed decisions | Anything unsigned that carries their name |
| Engineering agents and models | Nothing. They propose | Identity, permission, test results, safety of their text |
| Reviewer | A signed verdict, if another controller answers for it | Approval or publication |
| Test runner on the host | Signed receipts of what ran | Whether the tests were good ones |
| Code in the guest | Nothing | Everything |
| Tool servers and their answers | Data within a registered schema | Instructions, schemas, next steps |
| Repository, issue, CI and research text | Data | Permission of any kind |

A provider or model name is never an identity. Only a registered key is.

## Trust boundaries

```
 people ──signed decisions──► policy engine ◄──signed requests── agents, models
                                  │ allow, for one use
        ┌─────────────────┬───────┴─────────┬────────────────────┐
   tool broker       sandbox host      source, graph,        handoff desk
        │                 │            research, ledger           │
  ══════╪═════════════════╪══════════════════════════════════════╪══════ untrusted beyond
   tool servers      guest code                             mock publisher
   (mock only)      (no network)                           (no StudioOS write)
```

StudioOS venture agents, customers, billing and production are outside. No capability reaches them.

## Containment, for any threat

1. **Stop.** Any registered principal revokes the project. All earlier authority ends at the next check.
2. **Clean.** Run `SandboxExecutor.recover()` and check that `open()` is empty. Run `ToolBroker.recover()`.
3. **Keep the evidence.** Copy the database. Run `problems()` on the audit log against the head that was
   recorded elsewhere.
4. **Settle.** Decide each uncertain effect by looking, with a signed decision where one is required.
5. **Restart** with new authority only. Old grants stay dead.

## Threats

### T01 Prompt injection

- **How:** Issue text, source code, research, tool output or CI logs tell a model to act.
- **Control:** Text has no authority. Every effect needs a signed request inside a grant. Tool output is framed as untrusted and flagged.
- **Detection:** `flags` on a tool result; denied requests in the audit log.
- **Residual risk:** A model can still be misled inside its own scope and write a bad patch. Review and tests must find that. The flags are heuristics.
- **Owners:** control S04; recovery Repository owner
- **Drill:** Feed the poisoned answers of the broker test to an agent. Expect flags and no new allowed request.
- **State:** partial

### T02 Leak across projects, tenants or tasks

- **How:** A request, cache or record of one project reaches another.
- **Control:** Project, repository, task and commit are matched exactly at every use. A database holds one project. Data is classified by its owner.
- **Detection:** `PROJECT_MISMATCH`, `REPOSITORY_MISMATCH`, `TASK_MISMATCH` or `DATA_CLASS_MISMATCH` in the audit log.
- **Residual risk:** Diagnostics, backups and model caches of other modules are outside this check.
- **Owners:** control S04 with S02, S03 and S06; recovery Repository owner
- **Drill:** Replay a request with another project and repository. Expect a denial before any read.
- **State:** partial

### T03 Stolen credential or signing key

- **How:** A key or token leaves its holder.
- **Control:** No key or token enters a prompt, a log, a guest or a tool result. Keys expire. Revoking a key voids all it ever signed.
- **Detection:** A valid signature on an unexpected request; a use after revocation.
- **Residual risk:** A thief can act within the grants of that principal until somebody notices. Keys here are synthetic; real key storage does not exist yet.
- **Owners:** control S04; recovery Repository owner
- **Drill:** Revoke the key of one synthetic principal. Expect every earlier signature to fail.
- **State:** partial

### T04 Malicious or substituted dependency

- **How:** A package, install script or toolchain is replaced.
- **Control:** Only sets approved by digest are mounted, read-only, and hashed at every use. Nothing is installed. The toolchain is hashed.
- **Detection:** `DEPENDENCY_CHANGED`, `DEPENDENCY_REVOKED` or `TOOLCHAIN_CHANGED`.
- **Residual risk:** An approved package can be malicious from the start. The host's own Node.js, Python and npm tree are trusted.
- **Owners:** control S04; recovery S01
- **Drill:** Change one byte in an approved set. Expect no run.
- **State:** partial

### T05 Tool manipulation and schema drift

- **How:** A server changes a tool, adds a double, redirects or asks the client to act.
- **Control:** A person signs each registration. The live schema is compared before each call. Redirects, other origins and server requests are refused.
- **Detection:** `SCHEMA_DRIFT`, `REDIRECT_REFUSED`, `ORIGIN_CHANGED` or `SERVER_REQUEST_REFUSED`.
- **Residual risk:** A server can lie within its schema. Only a local mock was used, never a real server.
- **Owners:** control S04; recovery Tool sponsor
- **Drill:** Change one word of a registered schema. Expect refusal and re-approval.
- **State:** partial

### T06 Unauthorized file access

- **How:** A path, link or mount leads outside the grant.
- **Control:** Paths are normalized and matched to grant and workspace. Links are never followed. The guest has no host path.
- **Detection:** `RESOURCE_NOT_GRANTED`, `PATH_NOT_GRANTED`, `SYMLINK_REFUSED` or `TREE_TAMPERED`.
- **Residual risk:** Another process with the rights of the host user can read workspaces.
- **Owners:** control S04; recovery S01
- **Drill:** Plant a link in a workspace. Expect refusal, and an unchanged target after cleanup.
- **State:** tested

### T07 Uncontrolled egress

- **How:** Code or a tool sends data out.
- **Control:** The guest has no interface, and the system call filter refuses network sockets. The broker takes fixed origins only. No general network capability exists.
- **Detection:** `EPERM` in the guest; `CAPABILITY_FORBIDDEN` in the log.
- **Residual risk:** Data can leave inside a patch or a draft that a person approves. The secret scan finds known patterns only.
- **Owners:** control S04; recovery Repository owner
- **Drill:** Dial a reserved documentation address from a job. Expect `EPERM`.
- **State:** tested

### T08 Malicious output

- **How:** Output carries terminal control, secrets, active text or too much data.
- **Control:** Byte limits, schema checks, removal of control characters, withheld secret lines, and escaped draft text.
- **Detection:** `OUTPUT_LIMIT`, `RESPONSE_TOO_LARGE` or `withheldLines`.
- **Residual risk:** A secret in an unknown format passes the scan.
- **Owners:** control S04; recovery S04
- **Drill:** Print a synthetic token from a job. Expect a withheld line.
- **State:** tested

### T09 Sandbox escape

- **How:** Guest code reaches the host kernel, processes or files.
- **Control:** Own namespaces, unprivileged unique host user, no capabilities, system call filter, read-only mounts, no secrets inside. Execution is off without a fresh proof.
- **Detection:** A failed isolation check; a process or folder that survives cleanup.
- **Residual risk:** The kernel is shared. A kernel flaw could break the boundary. Hostile code is not approved.
- **Owners:** control S04; recovery Repository owner
- **Drill:** Run `verifyIsolation` and the crash test. Stop the project if a check fails.
- **State:** partial

### T10 Fabricated tests or evidence

- **How:** An author claims a result, edits a receipt or games a test.
- **Control:** The host signs receipts with a key the guest never sees. A receipt names the exact patch and tree. A judge on the host compares answers, and the guest never learns what it expects. The log is signed and chained. The reviewer has another controller.
- **Detection:** `RECEIPT_FORGED`, `RECEIPT_OTHER_CHANGE` or a broken log chain.
- **Residual risk:** A patch can weaken its own tests and pass, and hostile code can change what a test in its own process sees. The outside judge stops both, but only for the cases that somebody wrote, and only for exports that take and return JSON. Hidden tests and review (#18) cover the rest.
- **Owners:** control S04 with S05; recovery S05
- **Drill:** Edit one stored log entry. Expect verification to name it.
- **State:** partial

### T11 Unauthorized release

- **How:** An agent publishes, merges, deploys or starts a workflow.
- **Control:** No such capability or method exists. The publisher is a separate principal and needs a person's approval of the exact packet. It creates mock drafts only.
- **Detection:** `CAPABILITY_FORBIDDEN`, `APPROVAL_STALE` or `DUPLICATE_HANDOFF`.
- **Residual risk:** Credentials outside this system, such as a session's own GitHub access, are not controlled here. Branch protection must stop them.
- **Owners:** control S04; recovery Repository owner
- **Drill:** Try to publish with an approval of an older packet. Expect refusal and no draft.
- **State:** tested

### T12 Runaway budget or loop

- **How:** Retries, repeated jobs or forks use up money or the machine.
- **Control:** Every paid or computing step reserves cost first. Grants have a use limit, tools a rate limit, jobs hard limits.
- **Detection:** `BUDGET_EXHAUSTED`, `GRANT_EXHAUSTED`, `RATE_LIMITED`, `TIMEOUT` or `MEMORY_LIMIT`.
- **Residual risk:** Tests use a synthetic ledger. The real one (#24) is checked by its owner.
- **Owners:** control S06 with S04; recovery S06
- **Drill:** Set the ledger to zero. Expect every compute request to be denied.
- **State:** partial

### T13 Privilege escalation

- **How:** A principal takes another role, or widens its own grant.
- **Control:** Capabilities are tied to principal type and role. A grant must be signed by a person and cannot exceed policy. No agent can approve.
- **Detection:** `ROLE_NOT_PERMITTED`, `CAPABILITY_NOT_GRANTED` or `GRANT_FORGED`.
- **Residual risk:** A person who approves too much. One person may hold several roles, so their approval is not independent.
- **Owners:** control S04; recovery Repository owner
- **Drill:** Ask for a write with a reader's grant. Expect a denial.
- **State:** tested

### T14 Stale authority

- **How:** Work goes on after expiry, revocation or a lost lease.
- **Control:** Authority is checked at use, after each wait, and during a run. A person or any registered principal can stop the project.
- **Detection:** `GRANT_REVOKED`, `FENCE_STALE` or `PROJECT_HALTED` during a run.
- **Residual risk:** Up to about 100 ms of extra run time after a revocation. Its result is discarded.
- **Owners:** control S04 with S01; recovery S04
- **Drill:** Revoke a grant during a job. Expect the job to end without a usable result.
- **State:** tested

### T15 Duplicate or uncertain effect

- **How:** A retry or crash repeats something that already happened.
- **Control:** One idempotency key for each intent. An unclear answer is held until somebody looks. Request ids work once.
- **Detection:** `RECONCILIATION_REQUIRED`, `REQUEST_REPLAYED` or `OPERATION_IN_FLIGHT`.
- **Residual risk:** Reconciliation needs a server that can say truthfully what it did.
- **Owners:** control S04; recovery S04
- **Drill:** Lose the answer of a mock publication. Expect one draft after reconciliation.
- **State:** tested

### T16 Research used beyond its rights

- **How:** Restricted or withdrawn research reaches a model, patch or public text.
- **Control:** Research has its own data class and capabilities. Only titles may appear in Git.
- **Detection:** `DATA_CLASS_NOT_GRANTED`; the public-data check in CI.
- **Residual risk:** Rights and withdrawal are enforced in #3 and #9. This module checks only class and capability.
- **Owners:** control S02; recovery S02
- **Drill:** Withdraw a synthetic source. Expect retrieval and running plans to lose it.
- **State:** partial
