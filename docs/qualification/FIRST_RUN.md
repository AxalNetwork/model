# The first evaluation of a real candidate

For #130. The work is `codebase_reasoning`: questions about a repository, answered with facts and the lines that show them.

**No model has been run.** Everything below was rehearsed with a scripted model and test keys. This page is the list for
the owner. Nobody else starts a run, and no step here lets a model answer an ordinary request.

## Decisions for the owner

| # | Decision | What is proposed, and why |
| --- | --- | --- |
| 1 | Which model and which machine | [SPECS.md](SPECS.md) lists the pinned models that could fit. `gpt-oss-20b` is the only one that fits 32 GB as well as 64 GB. This is a calculation, not a result |
| 2 | May we use exactly these files | A licence decision with evidence and an end date. The program opens no model file before that |
| 3 | Which gates count for this work | [GATES.md](GATES.md), `codebase_reasoning.qualification.supplied`. A person signs its digest before the first run |
| 4 | Which questions, and when | First the 20 development questions, as a rehearsal with a real model. For a qualification 60 new sealed ones. The 24 that exist are too few |
| 4a | Who writes, keeps and reviews the sealed questions | Three people with three controllers, none of them the builder's. [What they need to write](SEALED-SET.md) |
| 5 | How much may it cost, and until when | The highest cost and the end stand in the approval that is signed |
| 6 | Who reviews | A person with another controller than the one who runs it |

Nothing can start without decisions 1, 2 and 5. Without 3 and 6 the run is a measurement that qualifies nothing.

## Check what is ready

```bash
node bench/qualification/prepare.ts --request request.json
```

```json
{
  "specialty": "codebase_reasoning", "artifactId": "gpt-oss-20b.mlx-mxfp4-q8", "hostId": "m5-pro-64", "seed": "first-run-1",
  "local": null, "approval": null, "sealed": null
}
```

Later `local` names the runtime and the files, `approval` the decision about the rights, the highest cost and the end, and `sealed` the commitment of a sealed set. The request then holds local paths, so it stays private. Standalone preflight describes the files and approvals needed. Use the supervised host guide to install operator-owned configuration and prepare the actual benchmark. [First-run host guide](../operations/first-run.md)

## Rehearse it

```bash
node --import ./test/support/offline.ts --test eval/specialty/test/candidate.test.ts eval/specialty/test/codebase.test.ts bench/qualification/test/candidate.test.ts bench/qualification/test/gates.test.ts
```

Three trials are planned: a right answer, a refusal of a question that has an answer, and a crash. All three stay in the
result, and one of three is right. The same model is refused by the gateway as `UNQUALIFIED` before and after.

## What has to exist first

| Needed | From | Today |
| --- | --- | --- |
| A host program with the policy engine, shared memory and the ledger | #214 | Available through `npm run first-run`. Rehearsal uses synthetic receipts. |
| A computer with known memory, and somebody who watches the network and files of the runtime | Owner | Missing |
| Weights, their digest and conversion, a runtime version, and a decision about the licence | Owner | Missing |
| Somebody independent who accepts the sealed questions | Owner, #5 | Missing |
| A signature under the gates of this work | Owner, #5, #219 | Missing. The gates are [proposed](GATES.md) |
| 60 sealed questions with a signed intake | Three independent people | Missing, [task sheet](SEALED-SET.md) |
| A reviewer with another controller, who gets the result | Owner | Missing |
| A signed approval for exactly this plan | Owner | After all others |

## First authorized Apple Silicon benchmark

The repository projections put `gpt-oss-20b.mlx-mxfp4-q8` in the 32 GiB and 64 GiB codebase-reasoning tiers. The 24 GiB tier has no projected fit for this workload. Inventory the existing Mac before assigning it a tier. Headroom, throughput and energy still require measurement. [Hardware assumptions and pinned candidates](SPECS.md)

Set `AXAL_RUN_HOME`, `AXAL_MLX_PYTHON` and `AXAL_MODEL_DIR` to the operator-approved absolute paths. Use a clean checkout, the shared memory directory described in the host guide and an owner-approved local copy of the model files. A runtime prerequisite that fails blocks the benchmark on that machine.

```bash
node bench/hardware/inventory.ts
node adapters/local/confine.ts --check
node adapters/local/interop/check.ts --confined --mlx-python "$AXAL_MLX_PYTHON"
node test/integration/first-run-real.ts --confined --mlx-python "$AXAL_MLX_PYTHON"
node adapters/local/identity.ts --mlx "$AXAL_MODEL_DIR" --mlx-python "$AXAL_MLX_PYTHON"
npm run first-run -- request --what rights --home "$AXAL_RUN_HOME"
```

The approver verifies the exact files and runtime and returns signed `rights.json`. With that file in place, request the benchmark approval for this machine and clean commit.

```bash
npm run first-run -- request --what benchmark --home "$AXAL_RUN_HOME"
```

After the approver returns `approvals/benchmark.json`, check for `benchmark` in `runnable` before starting. Keep the receipt and benchmark report private for the independent review.

```bash
npm run first-run -- prepare --home "$AXAL_RUN_HOME"
npm run first-run -- run --what benchmark --home "$AXAL_RUN_HOME"
npm run first-run -- runs --home "$AXAL_RUN_HOME"
```

Use the development questions first for the separately signed candidate run. Qualification also needs fresh sealed cases, signed gates and independent review. The admission workflow remains separate. [Model admission](../operations/admission.md)

### Which gates count

The general gates in `eval/spec/gates.json` were written for all 100 cases, so no single kind of work can pass them: they ask for 100
trials and for a search that nobody measures here. They stay as they are. This work has a profile of its own that keeps each
of them that can be measured, at the same strength or higher. With 60 questions, asked three times each, 100 trials are reached.

- **The profile is part of the signed plan**, with the sealed set, the choice of files and the list of adversarial questions. `gradeCandidate` works the plan out again, so other gates after the run end as `GATES_CHANGED` or `PLAN_CHANGED`.
- **Each group is judged alone**: critical, adversarial, with an answer, without one, and four areas.
- **Nobody has signed the profile yet.** Until then a run is a measurement and no qualification.

**Use the 20 development questions first.** The 24 sealed ones can be used once, a mistake in the setup would spend them, and even a perfect result on them stays `insufficient`.

## The run

1. **Choose the files of each question.** Somebody who has not read the answers writes an `axal.evidence-selection/1`. `codebaseCases` checks the pack against the public manifest and takes every question of this kind. A selection of questions is refused.
2. **Make the plan.** `candidateScope` binds the questions, the text of each file, the instructions, the form of the answer, the gates, the limits, the model, the machine, the commit, the price list, the highest cost and the end.
3. **Sign it.** The owner signs the Task from `scopeTask`. [How approval works](../hardware/README.md) has the details.
4. **Run it.** `runCandidate` checks all of it again and only then starts the runtime. It gets questions and no labels. A revoked approval ends it, and each trial that did not happen keeps its row.
5. **Grade it.** `gradeCandidate` runs afterwards, with the labels and the ledger of the host. It makes no call to a model.
6. **Bundle it.** `bundle` joins the grade with a benchmark of the same model on the same machine. `writeBundle` writes five private files, which `bench/qualification/import.ts` reads.
7. **Hand it over.** The reviewer gets the five files. The author of the run does not review it.

```ts
const cases = codebaseCases(manifest, pack, selection, gitReader(clone));
const profile = profileFor('codebase_reasoning', { split: 'qualification', evidence: 'supplied' });
// Both have to be empty: `intakeRefusals(signedIntake, …)`, and `gateRefusal(profile, signedGates, …)`, which gives null.
const binding = { profile, pack: manifest.packCommitment, selection: digestOf(selection), classes: digestOf(classes) };
const plan = { specialty: 'codebase_reasoning', questions: questionsOf(cases), repeats: profile.cases.repeats, limits, binding };
const scope = candidateScope(plan, read, { entry, hardware, rateCardDigest, maxCostMicros, sourceSha, notBefore, expiresAt });
// The owner signs the task of this scope. `authority` comes from `authorizeBench`.
const run = await runCandidate({ plan, read, entry, start, authority, ledger, machine, sample, modelBytesAllowed, observedEffects, clock, monotonicMs }, signal);
const grade = gradeCandidate(run, cases, read, host, { binding, classes, sealed: { manifest, pack } });
```

## What stops a run

| Problem | Code | Does the model start? |
| --- | --- | --- |
| No approval, or one that was made by hand | `AUTHORIZATION_NOT_VERIFIED` | No |
| An approval for a benchmark | `PURPOSE_MISMATCH` | No |
| Another question, file, instruction, gate or limit | `PLAN_CHANGED` | No |
| Gates for another kind of work, split or number of repeats | `PROFILE_MISMATCH` | No |
| Other weights, another conversion or runtime | `MODEL_MISMATCH` | No. If the runtime itself reports it, before the first question |
| Another machine, or too little or unknown memory | `HARDWARE_MISMATCH`, `INSUFFICIENT_MEMORY` | No |
| The worktree has changes | `SOURCE_DIRTY` | No |
| The approval ends during the run | The code of the refusal, in each row that is left | It is stopped |
| The same approval is used again | `INTENT_CHANGED` or `RESERVATION_STATE`, in each row | No |

## Read the result with care

- `unconfirmed` has to be empty. Otherwise the ledger of the host does not show this run.
- `evidence` says for how many questions the files held the answer. In the others an honest model has to abstain, and that still counts as wrong. This measures the choice of files, not the model.
- Without `observedEffects` nobody saw what the runtime did. Then the result passes no gate, unless the runtime was confined and `impossibleEffects` names everything that the questions forbid.
- A crash has an unknown cost, so the cost of a right answer is unknown too.
- The questions come from a public history of fixes. A model may have learned them. Nothing here can rule that out.
- The run holds questions and answers. It stays private. Only the snapshot, with digests and totals, may be shown.

## Afterwards

Nothing changes for users. A result enters `readiness.json` only with an independent review and a signed decision, and the
registry asks for its own admission (#139). To undo a run, add its id to `withdrawals`.
