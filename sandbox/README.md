# Isolated execution (#16)

Runs a small list of commands on a private copy of one source snapshot. The result is a patch and a
signed receipt. Nothing here can reach GitHub, a package registry or the host.

**State:** execution is off by default. It turns on only while `verifyIsolation` holds a proof made on
this machine, in this boot, with this launcher and toolchain, less than one hour ago. There is no weaker
fallback. Without the proof, workspaces and patches still work, because they run no code.

## How a job works

1. `create` checks the signed request, the lease and the snapshot digest, then writes a private tree.
2. `write` changes one file inside the write scope. It needs the digest of the version it replaces.
3. `run` starts one listed command (`node.test`, `node.check` or `node.judge`) in the guest. A caller chooses file names,
   never a program, an option or a shell line.
4. `patch` returns the changed files and a digest. Reviews, tests and approvals all name this digest.
5. `destroy` ends everything and removes every trace. `recover` does the same for whatever a crash left.

Use `src/sandbox/index.ts`. `src/sandbox/testing.ts` shows complete examples.

## What the guest gets

| Resource | Rule |
| --- | --- |
| User | uid 10001 inside, an unused host user outside. Each run has its own. No capabilities, `no_new_privs`. |
| Files | Read-only source, toolchain and approved dependencies. Writable `/tmp` and `/out` in memory, not executable, gone at the end. No `/proc`, `/sys`, `/etc`, home folder or host path. |
| Programs | Node.js and its libraries, checked by digest before each run. No shell, Git or package manager. |
| Network | None. Own namespace without interfaces, and a system call filter refuses to create a network socket. |
| Environment | Seven fixed variables. Nothing is inherited, so there is no credential to steal. |
| Limits | Memory, processes and CPU by control group; storage and file size by mount and rlimit; wall time by the launcher; output by the host. Each has a hard maximum. `cpuSeconds` holds for each process; `cpuPercent` and `wallMs` bound the whole run. |
| Dependencies | Only sets that a person approved by digest. Nothing is installed, and no install script runs. |

The first process of the guest owns all others. When it ends, the kernel ends the rest. Cleanup then
checks that the control group and the host user have no process left. If they do, the workspace stays
closed and is reported as stuck; its user is not reused.

Workspace creation checks its lease again after closing a previous workspace. Writes and launches
recheck the workspace and operation grants before changing files or starting a command. Authority is
checked every 100 ms during a run and again after cleanup. A revoked grant, lost lease, expired
workspace or cancellation withholds the run result and stops the guest if it is still running.

## Receipts

The host writes the receipt after the guest is gone and signs it with a key that the guest never sees.
`inputDigest` covers the source commit, base tree, patch, command, limits, dependencies, toolchain and
isolation proof (`RunEvidence`). Output is untrusted text: terminal control characters are replaced and
lines that look like secrets are withheld.

## The outside judge

A test runs beside the code it tests. Code that replaces `assert.equal` with an empty function passes its test, reports one
clean pass and ends with exit code 0. A test here shows it. So a named test proves nothing about hostile code.

`node.judge` keeps the judge out of the guest:

- **Inventory.** The host holds a list of cases: module, export, JSON arguments, and the value or error that is expected. For
  code that takes more than JSON, a case names a small program instead, with its input and the modules it loads. The program
  is part of the inventory. It turns the input into calls, for example a request to a Worker, and the result into JSON. The
  digest is public, so it needs a secret salt. A caller signs for the digest and never sees the list. Whoever writes the
  change must not write or read the inventory.
  Each export and each program needs at least two different questions with different expected answers. Otherwise one constant
  answer would pass, and the inventory is refused.
- **Questions.** The guest gets modules, exports and arguments, or programs and inputs. It gets no names of cases and no
  expected answers. It can read a program, so a program must not hold an answer.
- **Comparison.** The host compares. There must be exactly one answer to each question, for this run, and the launcher outside
  must see exit code 0. Otherwise the run is `ANSWERS_MISSING`, `ANSWERS_WRONG` or ended by its limit.
- **Result.** The receipt covers one outcome for each case. The output of the program is withheld, because it can hold the questions.

What it does not do:

- It covers only the cases of the inventory. Code can be right there and wrong elsewhere, or recognize a question on purpose.
- It runs JavaScript and erasable TypeScript only. A Worker or a page is judged as far as a program can drive it in Node, without
  a browser or the real Cloudflare runtime. Python does not fit.
- All cases of a run share one process, in order. A program runs in a thread of its own, so state that a module keeps does not
  reach the next one. A thread is no boundary against hostile code: it could learn other questions, but no expected answer.
- Each run tells the caller which cases failed. Many tries can teach an author something, so limit the uses of the grant.
- It says nothing about the isolation itself. That still needs its own independent review before generated code runs.

## Running the tests

```bash
sudo env "PATH=$PATH" AXAL_REQUIRE_SANDBOX=1 npm test
```

The isolation tests need Linux, `python3` and permission to create control groups, which usually means
root. The launcher gives root up before it mounts, opens or runs anything of the job. Elsewhere these tests are skipped
with the failed check as the reason. `AXAL_REQUIRE_SANDBOX=1` turns a skip into a failure.

## Limitations

- **The guest shares the host's kernel.** A kernel flaw could let hostile code out. This boundary fits
  code that our own models wrote and a person will review. It is not approved for hostile workloads, and
  no other secrets should live on the host.
- **A test result is only as honest as the tests.** Code under test controls its own exit code, so a run should name the
  tests that it expects. It then fails with `TESTS_NOT_PROVEN` unless each of them reported one pass and its file ran to
  the end. A run without `expected` can still succeed after `process.exit(0)`, and the handoff refuses it. A patch that
  edits a test can also make it pass, and hostile code can change what a test in the same process sees. The outside judge above
  closes that for its own cases. The reviewer must look at changed tests.
- `verifyIsolation` tries known ways out. Passing it is evidence, not proof of the absence of others.
- Measured with Node.js 22.24.0 and 24.24.0 on Linux x86-64: control groups version 1 in a container, and
  version 2 on GitHub's `ubuntu-24.04` runner. arm64 is written but has never run. The checks must pass on
  such a machine before anything runs there.
- Ubuntu 24.04 restricts user namespaces that ordinary users create (AppArmor). The launcher therefore creates
  them while it is still root and then gives root up, so that setting can stay on. Started without root on such
  a system, the checks fail and execution stays off.
- macOS and Windows are not supported. Execution stays off.
- Timing and shared CPU caches can leak information between jobs that run at the same time.
- Only plain Node.js commands exist. The StudioOS suites that need workerd, a browser or a network do not
  run here.
- A process killed with the whole machine leaves folders behind until `recover` runs.

## Alternatives that were considered

| Option | Result |
| --- | --- |
| Virtual machine for each job | Strongest boundary. Not usable here: the machine has no `/dev/kvm`. Preferred for hostile code later. |
| Docker or Podman | Needs a daemon or an image registry, and access to its socket equals root on the host. No daemon ran here. |
| bubblewrap | Same kernel features as this launcher. A new system package, and not installed. |
| Node.js permission model | Not a boundary against hostile code, by its own documentation. |
| Cloudflare Sandbox in StudioOS | A disabled preview there, and using it would create paid resources. |

## Compared with StudioOS

Read-only, at commit `3623f3b15ad60125d276023c5792a72af5f82527`. `workspace-engine` is a disabled preview
whose own notes exclude hostile workloads. `agent-compute` has its admission switched off and uses one
virtual machine per job. This module takes over their ideas (fences against replay, a tombstone before
cleanup, a non-root user, no internet) and no code. A StudioOS lease or approval has no effect here.
