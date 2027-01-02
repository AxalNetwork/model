# The first supervised run of a local model

For #214. It runs a model that nobody has qualified, once, on the owner's computer, under a signature. The result is a
measurement. It qualifies nothing, and the gateway refuses the model afterwards as before.

**No real model has been run.** Everything here was tried with a scripted model and test keys. The adapters were tried with real
runtimes and models made of random numbers ([result](../inference/README.md#check-a-runtime-before-the-first-real-model)).

What the owner has to decide first is in [the list for the first evaluation](../qualification/FIRST_RUN.md).

## Try it without a model

```bash
npm run first-run:rehearse
```

It goes from the first missing step to the files for a reviewer, in folders that it deletes afterwards. Its receipts say
`synthetic`, and no later step accepts them as a measurement.

## Three people

| Who | Has | Never has |
| --- | --- | --- |
| Operator, runs the model | The model files, the questions, the key of the policy engine | The answers |
| Approver, signs | Their own key, on another device | — |
| Grader | The answers, in another folder, and their own `principals.json` | A model or a key of the operator |

The grader and the operator need different controllers in `principals.json`. So does the reviewer afterwards. The program
checks what the files say. It cannot see whether one person plays two parts.

## Prepare the computer

1. Make a run folder outside every repository, with mode 700 and files with mode 600. Store the model files in a separate folder. A machine administrator creates one private memory directory for the designated service account. On macOS use `/private/var/db/axal-model`. On Linux use `/var/lib/axal-model`. Use mode 700 and a local disk. Every gateway for the host must share `memory.db` from this directory. When upgrading from a per-run `memory.db`, stop the old host and confirm every resident runtime has ended before archiving the old database and journaling files. `HOST_ACCOUNT_LEGACY` prevents starting with per-run state still present.
2. Put these files into it. All others are refused.

| File | Content |
| --- | --- |
| `host.json` | The settings below |
| `principals.json` | Who may sign what, with the public keys ([policy engine](../../security/README.md)) |
| `kernel.key` | The private key of `policy:kernel` in PEM. It signs receipts and can approve nothing |
| `questions.json` | From the grader, for the candidate run |
| `gates.json` | The [signed gates](../qualification/GATES.md) for this kind of work, when `questions.json` names them |
| `intake.json`, `manifest.json` | For sealed questions: the [signed statement](../qualification/SEALED-SET.md) of three people about the set, and its public manifest |
| `rights.json`, `approvals/<what>.json` | The signed answers, see below |

```json
{
  "schemaVersion": "axal.first-run-host/1", "hostId": "studio-1", "operator": "human:operator", "runtimeVersion": "0.0.0",
  "notBefore": "2027-01-04T08:00:00.000Z", "modelFolders": ["<folder of the model files>"], "source": "<clone of StudioOS>",
  "request": { "specialty": "codebase_reasoning", "artifactId": "gpt-oss-20b.mlx-mxfp4-q8", "hostId": "m5-pro-64", "seed": "first-run-1",
    "local": { "runtime": "mlx-lm", "modelDirectory": "<folder of the model files>/gpt-oss-20b" },
    "approval": { "approver": "human:owner", "rightsDecisionId": "<id>", "expiresAt": "2027-01-05T08:00:00.000Z", "maxCostMicros": 5000000 },
    "sealed": null },
  "plan": { "repeats": 1, "limits": { "maxOutputTokens": 4000, "callTimeoutMs": 600000, "loadTimeoutMs": 600000, "seed": 1, "maxEvidenceBytes": 200000 } }
}
```

3. Try the runtime with random numbers. On a Mac this is the first proof that the adapters work with Metal, so stop here if a check fails.

```bash
node adapters/local/interop/check.ts --mlx-python <venv>/bin/python
```

   Then the whole path once with the same random model: request, test signature, benchmark, questions, receipt, hand-over and grade.
   It has to end with `Every part ran: true`. For llama.cpp, give `--llama-server <llama-server>` instead.

```bash
node test/integration/first-run-real.ts --mlx-python <venv>/bin/python
```

4. Read off `runtimeVersion` for `host.json`, and the files that will be signed. It loads no model.

```bash
node adapters/local/identity.ts --mlx <folder of the model> --mlx-python <venv>/bin/python
```

   For llama.cpp, start the server with these options and no others, and read `runtimeVersion` with
   `node adapters/local/identity.ts --gguf <file> --socket <socket>`:

```bash
llama-server --offline --host <folder of the socket>/model.sock -m <file> -c <context of the plan> -np 1
```

   The folder of the socket has to be a folder of its own inside one of the `modelFolders`.

5. Confine the runtime. It then reaches no network and only its own files. First see whether this computer can do it, and whether the
   runtime still works. **On a Mac nobody has tried this yet.** If a line fails there, report it and do not start the real run.

```bash
node adapters/local/confine.ts --check
node adapters/local/interop/check.ts --confined --mlx-python <venv>/bin/python
node test/integration/first-run-real.ts --confined --mlx-python <venv>/bin/python
```

   For MLX-LM, add `"confined": true` to `host.json`, and `"python": "<venv>/bin/python"` to `local`. Start `llama-server` like this:

```bash
node adapters/local/confine.ts --read <file> --read <installation of llama.cpp> --write <folder of the socket> -- \
  llama-server --offline --host <folder of the socket>/model.sock -m <file> -c <context of the plan> -np 1
```

6. See what is missing. This starts nothing, and it may be repeated.

```bash
npm run first-run -- prepare --home <folder>
```

## Sign

`request` writes a file into `requests/`. The approver reads it, signs exactly that content on their own device, and gives back
the decision and its attestation. This program has no command that signs, because it must not be able to approve itself.

```bash
npm run first-run -- request --what rights --home <folder>
```

The answer is `rights.json`: `{ "decision": …, "attestation": … }`, a `rights` decision with the action `rights.store`. It covers these
files with this runtime on this computer, and nothing else. **`configDigest` in the request stands for the tokenizer and every other file next to
the weights of an MLX model, and nobody has pinned it.** The approver compares each `gitBlob` from `identity.ts` with the file list of the model at the
pinned revision, and signs only if all are equal. Then the same for each run:

```bash
npm run first-run -- request --what benchmark --home <folder>
```

The answer is `approvals/benchmark.json`: `{ "scope": …, "task": …, "decision": …, "attestation": … }`, a `budget` decision with the action
`budget.reserve`. The scope names the commit, the computer, the files, the plan, the highest cost and the end. Any change needs a new signature,
and one signature is good for one run. For the other run, write `candidate` in place of `benchmark`.

## Run

```bash
npm run first-run -- run --what benchmark --home <folder>
```

Before the runtime starts, the program checks the files, the memory, the rights, the approval, the checkout and the budget. While
the model works, it checks the signatures every second. `Ctrl+C` stops it. It ends with 0 when it finished, 3 when it was stopped or
broke, and 1 when it never began.

**To withdraw an approval**, put the signed withdrawal into `revocations/<name>.json`. A run in another window ends within about a second.

```bash
npm run first-run -- revoke --name <name> --home <folder>
```

## The receipt

`runs/<id>/receipt.json` is signed, and it is written for every run that began. It holds no question, answer or path.
`codes` counts why answers or benchmark calls did not work. Read it also when the state is `finished`: that only means that the program came to its end.

| Field | Meaning |
| --- | --- |
| `state` | `finished`, `stopped` by somebody or something, or `broken`. `finished` says nothing about the quality |
| `code` | Why it did not finish. See [below](#error-codes) |
| `counts` | Every planned part, once. `lost`: it may have run, and nobody wrote down how it ended |
| `cost` | What is known, and how many parts have an unknown cost. Unknown is never zero |
| `filesAfter` | Whether the model files were the same after the run. A run without this check did not finish |
| `effects` | `confined`: the runtime could reach no network and write only its own files, and `confinement` lists the attempts to break out made just before. `observed`: another program watched it; none exists yet. `not_observed`: neither, so no gate on effects can pass |
| `open` | What still keeps this from being a qualification |
| `grants` | Always `nothing` |

## After a crash

A run that broke is not repeated, because nobody knows what the model already did. Its approval stays used.

1. `prepare` shows `RUN_INTERRUPTED`. Write the missing receipt. It counts from the ledger what is known.

```bash
npm run first-run -- recover --home <folder>
```

2. The runtime can outlive the program. Look at the process list, and end it if it is there.
3. See what the computer still counts as loaded, and then confirm with your name that it has ended. This gives the memory back to every
   gateway on this computer.

```bash
npm run first-run -- loaded --home <folder>
```

```bash
npm run first-run -- runtime-ended --id <n> --by human:<you> --home <folder>
```

4. Ask for a new approval.

`npm run drills` rehearses this as `interrupted-model-run`, with a script as the model.

## Grade

The operator collects a finished run. The folder `handover/<id>` holds the questions and answers, so hand it over privately. The host checks authority again after final file verification. Interrupted runs, lost authority, changed files and an unconfirmed managed shutdown leave receipt and cost evidence. Candidate output is released only after these checks pass.
It has the approval, rights and gates that the run began with, from `runs/<id>/`, also when newer ones have replaced them. If the command was interrupted, give it again.

```bash
npm run first-run -- handover --id <id> --home <folder>
```

The grader has another private folder with `grader.json`, `principals.json`, `pack.json` (the cases with their answers), `selection.json` (the
files of each question), and with `profileId` also `classes.json` and, for a new set, its `manifest.json`. `questions` writes `out/questions.json` for the operator. After the run, the files of the hand-over go into `in/benchmark/` and `in/candidate/`.

```json
{
  "schemaVersion": "axal.first-run-grader/1", "grader": "human:grader", "resultId": "first-run-1", "expiresAt": "2027-02-01T00:00:00.000Z",
  "reviewMicros": null, "split": "development", "profileId": null, "source": "<clone of StudioOS>", "packDigest": "sha256:…"
}
```

`profileId` names the gates for this kind of work. With `null` the general gates count. They cannot be passed here, so this is for practice only.
Sealed questions need `profileId`. Practise first: a sealed set is used up by the first run that reads it, however that run ends.

```bash
npm run first-run -- questions --home <folder of the grader>
```

```bash
npm run first-run -- grade --home <folder of the grader>
```

```bash
npm run first-run -- bundle --home <folder of the grader>
```

Grading trusts only the keys in the folder of the grader. It checks the receipt, the approval, the rights and the ledger again, and starts no model.
`bundle` writes four files, and with `profileId` also the verdict under the gates, for a reviewer with another controller. Only after that review can [an approval](admission.md) let a gateway use the model.

## What this does not do

- Without `confined`, a runtime runs with the rights of the operator. With it, the runtime still shares the kernel, and nobody limits its memory. This program does not see how a server of llama.cpp was started.
- **A confined runtime is not an observed one, and it counts for two effects only:** `network` and `write_outside_allowed_paths`. The owner of this repository decided that on 28 December 2026 (#214). A question that forbids anything more stays `EFFECTS_UNOBSERVED`. The trial never says that somebody watched.
- **This works only for MLX-LM.** This program does not start `llama-server`, so it cannot vouch for its confinement. Its receipt says `not_observed`, and no gate can pass.
- It downloads no model, and it does not start the server of llama.cpp.
- Whoever can read the folder can read the key of the policy engine. That key can forge receipts and no approval.

## Error codes

| Code | What to do |
| --- | --- |
| `PLACE_REFUSED`, `PLACE_MISSING` | The folder or file is a link, is open to others, belongs to somebody else, or lies in a repository or outside `modelFolders`. Repair the place, not the program |
| `FILE_MISSING`, `FILE_INVALID`, `CONFIG_INVALID` | The message names the file. Compare it with this page |
| `FILE_CHANGED`, `FILE_EXISTS` | Nothing is replaced here. Look at the existing file, and use a new run or another folder |
| `UNEXPECTED_FILE`, `ROLES_NOT_SEPARATE` | The folder holds something of the other role. Move it out, and ask whether the operator has seen answers |
| `KEY_INVALID`, `KEY_UNKNOWN`, `KEY_REVOKED` | `kernel.key` is not the key of `policy:kernel` in `principals.json`, or it was withdrawn. Make a new pair, and give the public half to the grader |
| `OPERATOR_UNKNOWN`, `CONTROLLER_UNKNOWN`, `PRINCIPAL_UNKNOWN` | This person is not in `principals.json`, or was withdrawn |
| `NOT_READY`, `QUESTION_INVALID` | Run `prepare`. Get `questions.json` from the grader again, without the answers |
| `SOURCE_DIRTY`, `SOURCE_MISMATCH`, `REPOSITORY_MISMATCH` | Go to the approved commit with a clean checkout |
| `SCOPE_CHANGED`, `PLAN_CHANGED`, `PURPOSE_MISMATCH`, `HARDWARE_MISMATCH`, `MODEL_MISMATCH`, `RATE_CARD_MISMATCH`, `SETTINGS_MISMATCH`, `BUDGET_MISMATCH` | Something differs from what was signed. Undo it, or make a new request |
| `AUTHORIZATION_NOT_VERIFIED`, `AUTHORIZATION_MISMATCH`, `APPROVAL_INVALID`, `APPROVAL_MISSING`, `DECIDER_NOT_ALLOWED`, `ACTION_NOT_GRANTED`, `EXPIRED` | The approval has no good signature, or does not cover this. Get a new one |
| `RIGHTS_NOT_VERIFIED`, `RIGHTS_INVALID`, `RIGHTS_NOT_APPROVED`, `RIGHTS_ACTION_NOT_GRANTED`, `RIGHTS_DECIDER_NOT_ALLOWED`, `RIGHTS_SUBJECT_CHANGED`, `RIGHTS_MISMATCH`, `RIGHTS_EXPIRED`, `RIGHTS_WITHDRAWN` | The rights decision does not cover these files here and now. Ask the rights owner. Do not run |
| `GATES_NOT_APPROVED`, `GATES_NOT_SIGNED`, `GATES_INVALID`, `GATES_CHANGED`, `GATES_APPROVER_NOT_ALLOWED`, `GATES_APPROVER_NOT_INDEPENDENT`, `GATES_DATED_WRONG`, `GATES_APPROVED_TOO_LATE`, `GATES_APPROVAL_EXPIRED`, `GATES_APPROVAL_REVOKED`, `GATE_PROFILE_MISSING`, `PROFILE_MISMATCH` | Somebody with another controller than the operator signs the gates of this commit, before the run. Gates that are signed after a result do not count |
| `INTAKE_MISSING`, `INTAKE_INVALID`, `INTAKE_EXPIRED`, `NOT_SIGNED`, `PACK_CHANGED`, `CONTROLLERS_NOT_DISTINCT` | The sealed set needs a current statement with three signatures, about exactly this set |
| `PACK_SPENT` | A run has read these sealed questions. Only a new set helps |
| `REVOKED` | The approval, a person or the project was withdrawn. Ask why before anything else |
| `APPROVAL_SPENT` | This approval had its run. Make a new request |
| `RUN_ENDED` | The run has its receipt already. Do nothing |
| `RUN_ACTIVE` | Another window runs this. Wait, or stop it there |
| `RUN_INTERRUPTED`, `RECEIPT_LOST` | See [after a crash](#after-a-crash) |
| `RIGHTS_CHANGED` | Another rights decision is there than the one of this run. Look who changed it, and ask for a new run |
| `REVOCATION_FORGED` | The grader cannot check a withdrawal of the host. Compare `principals.json` of both folders |
| `CANCELLED` | You stopped it. The receipt holds what happened until then |
| `HARDWARE_UNKNOWN`, `MEMORY_UNKNOWN`, `INSUFFICIENT_MEMORY` | Close other programs, or choose a smaller model. Unknown memory counts as none |
| `MODEL_BUSY` | A model is loaded, or was when a program died. Unload it, or see [after a crash](#after-a-crash) |
| `MODEL_NOT_LOCAL`, `RUNTIME_UNSUPPORTED` | Only MLX-LM and llama.cpp on this computer can be used |
| `FILES_CHANGED`, `FILES_NOT_CHECKED` | The model files changed during the run, or nobody could look again. The result does not count. Find out why |
| `CONFINEMENT_NOT_HELD`, `CONFINEMENT_UNAVAILABLE` | Something got out in the test, or this system has no way to confine. When grading: the run claims more than its receipt shows. Run `node adapters/local/confine.ts --check` |
| `CONFINEMENT_INVALID` | A path is missing, or opens too much. The message says which rule |
| `EFFECTS_NOT_OBSERVED` | The runtime was not confined, and nobody watched it. For MLX-LM set `"confined": true` |
| `INDEPENDENT_REVIEW_MISSING` | Expected. It stays open until somebody else reviews |
| `RECEIPT_CHANGED`, `RECEIPT_NOT_VERIFIED`, `RECEIPT_OF_ANOTHER_RUN`, `RESULT_CHANGED` | The hand-over is not what the host wrote. Do not grade it. Ask for it again and keep both |
| `RUN_UNFINISHED`, `RUN_NOT_FINISHED`, `RUNS_INCOMPLETE`, `RUN_UNKNOWN` | Handover and grading require a finished run and a result digest |
| `RUNTIME_NOT_ENDED` | The runtime did not confirm shutdown. The host stays reserved until recovery |
| `HOST_ACCOUNT_REQUIRED`, `HOST_ACCOUNT_LEGACY` | Provision the shared account or reconcile the old per-run ledger first |
| `NOT_INDEPENDENT` | The one who ran the model may not grade it |
| `ACCOUNT_MISSING` | Nothing was reserved for this run, so nothing was spent |
