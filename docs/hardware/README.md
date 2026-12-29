# Choosing a machine and models (#6)

| File | Purpose |
| --- | --- |
| [MATRIX.md](MATRIX.md) | What should fit on which machine, and what an hour costs. Projections only |
| [MIXED_LOAD.md](MIXED_LOAD.md) | Several kinds of work at once: refuse or wait? Simulated only |
| `bench/hardware/inventory.ts` | Reads the hardware and runtimes of the machine it runs on |
| `bench/hardware/tiers.json` | Machines, assumptions and the quoted price |
| `bench/models/candidates.json` | Models and artifacts, with a commit and a SHA-256 for every weight file |
| `bench/models/comparators.json` | Documented prices of hosted models |
| `bench/models/run.ts` | The benchmark, with a scorecard for each model and load |

## Status

| Question | Answer |
| --- | --- |
| Has a real model been run? | **No.** No Mac, model or runtime was reachable |
| Is a purchase or a promotion recommended? | **No.** That needs a qualifying run |
| Which runs are proven? | The harness, with scripted models |

## Order of work on the real machine

1. **Take the inventory.** It prints no serial number, user name or host name. This step needs no approval
   for models, and its result decides which rows of the matrix matter.

   ```bash
   node bench/hardware/inventory.ts
   ```

2. **Get a rights decision** for each artifact that you want to run. An Apache-2.0 tag on a conversion is
   a claim of its uploader. Then put the pinned files on the machine. Nothing in this repository downloads
   them.
3. **Write a configuration outside Git**, because it contains local paths. See below.
4. **Run it.** The harness hashes the files first and refuses files or chat templates that differ from
   the catalogue.

   ```bash
   node bench/models/run.ts --config "$HOME/axal-bench/run.json" > "$HOME/axal-bench/report.json"
   ```

5. **Give the report to somebody else for review.** `assessment` lists what is missing. An empty list
   only means that the configuration can go to the comparison in #24.

```json
{
  "profile": "existing-mac", "seed": "2027-01-run-1",
  "approval": { "approver": "human:your-id", "expiresAt": "2027-02-01T00:00:00.000Z", "maxCostMicros": 100000000,
    "artifacts": [{ "id": "qwen3.5-9b.mlx-4bit", "rightsDecisionId": "dec_yourdecision1" }] },
  "subjects": [{ "artifactId": "qwen3.5-9b.mlx-4bit", "contextTokens": 32768, "parallel": 1,
    "mlx": { "modelDirectory": "/absolute/path", "python": "/absolute/path/to/venv/bin/python3" } }],
  "contexts": [8192], "parallel": [1], "builds": [false], "rounds": 3
}
```

Start with 8k, one call and no build, as above. The full matrix is the default when you leave out the last
line. For llama.cpp use `"llamaCpp": { "socketPath": "...", "weightFile": "..." }` and start `llama-server`
yourself with `--offline`. For builds add `"build": { "command": ["npm", "run", "check"], "directory": "..." }`.

Power needs administrator rights on macOS. Write `powermetrics` output to a file and name it in
`"powerLog"`. Without it, energy stays unknown.

## Approval that counts (#129)

The command line above has no way to verify a signature, so its reports are for your own information. For
a report that counts, the program that holds the policy engine of #4 calls `openRun` from
`bench/models/run.ts` with its engine, the signed approval and `gitRevision`. No such host program is set
up yet. A flag or a field in the configuration cannot replace it.

**1. Look at what has to be signed.** This starts no runtime and reads no weights:

```bash
node bench/models/run.ts --preflight "$HOME/axal-bench/run.json"
```

It needs three more kinds of field in the private configuration: `approval.notBefore`, `configDigest` for each MLX model, and `runtimeVersion` for each
subject. `rightsExpiresAt` on an artifact is optional. The output names no path and no person.

**2. A person with the `approve` role signs a `budget` decision** with the action `budget.reserve` on
`taskToSign`. The id and the text of that task come from a digest of the scope, so the signature covers:

| Field | Covers |
| --- | --- |
| `purpose` | A hardware benchmark. An approval for evaluating a candidate is another one |
| `sourceSha` | The checked-out commit of this repository, without any changed, new or hidden file |
| `hardware` | The profile name and the exact memory size |
| `planDigest`, `buildDigest` | Cases, search questions, rounds, limits, and the build beside the model |
| `models` | Weights, chat template, context, licence decision and its end, runtime and its version |
| `maxCostMicros`, `rateCardDigest` | The ceiling and the prices |
| `notBefore`, `expiresAt` | At most seven days |

**3. The run checks it all** before the first adapter exists, before each cell, before each batch of calls,
and before each search question. If the approval ends, nothing new starts. What already ran is paid once, and every planned
row stays in the report.

**4. `assess` needs the host again.** A report is a file, so its word `verified` counts for nothing.
`confirmReport` verifies the approval and compares every started row with the host's ledger.

An example refusal, from the preflight:

```json
{ "ready": false, "refusals": ["SOURCE_DIRTY", "APPROVAL_NOT_SIGNED"] }
```

| Code | Meaning |
| --- | --- |
| `AUTHORIZATION_NOT_VERIFIED` | Nobody verified the signature, or it was withdrawn |
| `DECIDER_NOT_ALLOWED`, `ACTION_NOT_GRANTED`, `NOT_APPROVED`, `POLICY_CHANGED` | The signature is good but does not permit this |
| `RIGHTS_EXPIRED`, `RIGHTS_WITHDRAWN`, `NOT_YET_VALID`, `WINDOW_INVALID` | Not valid now |
| `SOURCE_MISMATCH`, `SOURCE_DIRTY` | Another commit, or files that are not that commit |
| `HARDWARE_MISMATCH`, `MODEL_MISMATCH`, `RUNTIME_MISMATCH`, `PLAN_CHANGED`, `BUILD_CHANGED`, `BUDGET_CHANGED`, `PURPOSE_MISMATCH`, `SCOPE_CHANGED` | The run is not the approved one |
| `NOT_IN_LEDGER`, `OUTSIDE_WINDOW` | The report is not what the host paid for |

**Limits.** Ignored files such as `node_modules` are not part of the clean check. Whoever controls the host
program and its keys can still sign anything, so a second person has to review the result (#24).

## What the benchmark does

- **Three rounds.** Models change in a seeded random order in each round. Every model gets the same text,
  the same order of cases and the same time limits.
- **Cold and warm.** Each cell starts from an ended process when the harness manages the runtime. That is
  true for MLX-LM. For `llama-server` there is no cold result.
- **Loading apart.** `loadMs` covers hashing and loading the weights. The first answer after a cold start
  takes `loadMs` plus the time of the cold call.
- **One model in memory.** Before each cell the harness ends every other runtime that it manages. A
  `llama-server` keeps running, so its memory counts against the other models.
- **No cached prompts.** Each prompt starts with a different value. `cacheUncertain` counts calls where
  the runtime did not confirm that nothing was reused.
- **A planned cell is never left out.** A refused or failed one appears with its reason.
- **Unknown stays unknown.** If one reading of memory, swap or power is missing, the summary is `null`.

## Limits

- The eight cases are small and synthetic, and generated code is parsed but not run. Real repairs are
  measured by #17 and #23.
- A percentile needs 10, 100 or 500 calls for p50, p95 or p99. Three rounds of eight cases give p50 only.
- MLX-LM reports its own peak memory. For llama.cpp only the memory of the whole machine is measured.
- MLX-LM answers one call at a time. With two calls at once, the second waits, and its first-token time
  includes that wait.
- Weights are hashed in full only the first time, so the first `loadMs` of a model is longer.
- A report from the command line says `operator_statement` and can never qualify a model. See the next section.
- The private model register was not read. Compare its candidate table with `candidates.json`.
