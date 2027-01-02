# Local inference gateway

`InferenceGateway.run(request, signal)` in `src/inference/index.ts` is the only way to a model. It
returns `completed`, `refused` (nothing ran), `failed` (it ran and was paid for) or `review_required`.

## What it checks, in order

1. The authorizer from #4 allows this use. High risk also needs a human review.
2. Evidence from #9 is permitted, current, unchanged and no more sensitive than the request.
3. The complete prompt contains no credential or private link.
4. A model is eligible: rights, qualification for this task on this machine, context, memory, price.
5. The budget holds the worst case, and the machine has memory for the model.
6. The loaded weights, runtime version, chat template and configuration files equal the registry entry.
7. The output matches its schema. A tool call is only a proposal and is never executed here.

The gateway checks permission, model rights, licence expiry and qualification before opening the runtime, before generation, and before releasing the answer. It checks them again before each plain-text chunk. Text that used evidence waits for the full answer and a fresh evidence read. A withdrawal stops further output and the completed work is still billed.

In the offline withdrawal fixture the adapter emits one chunk, the registry records a newer rejection, and the remaining chunks and completed answer are withheld. The request returns `UNQUALIFIED` with one settled attempt. Other withdrawal paths return `NOT_AUTHORIZED`, `RIGHTS_MISSING`, `RIGHTS_EXPIRED` or `EVIDENCE_REFUSED`.

```bash
node --import ./test/support/offline.ts --test src/inference/test/withdrawal.test.ts
```

## Kinds of work

A request may name a `specialty`. Then only a model that was qualified for exactly that kind of work may
answer. A general qualification does not count for a specialty, and one specialty does not count for another.
`SPECIALTY_RULES` gives the task class, the capability and the planner profile of each one:

`codebase_reasoning`, `typescript_react`, `hono_workers`, `d1_sql`, `agent_orchestration`, `mcp_tools`,
`bug_diagnosis`, `security_review`, `ci_deployment`, `venture_workflow`, `cloudflare_infrastructure`,
`engineering_planning`, `venture_research`, `investor_intelligence`, `venture_operations`.

The four kinds of venture work name no planner profile, so the gateway refuses them and a person does the work.
[STATUS.md](../qualification/STATUS.md) lists the candidates. **No model is qualified for any of them.**

## What stands in the way of a real model

`specialtyPreflight(input, clock)` answers that for one kind of work. It is a pure function: it starts no runtime, books
nothing and changes no registry. It reports every gate, not only the first, and **a clear report grants nothing**. The
gateway asks everything again for each request.

| Gate | Asks | Codes |
| --- | --- | --- |
| `profile` | Does the planner have the profile? | `PROFILE_MISSING` |
| `profile_scope` | Can it use the right kind of local model, and only read where reading is enough? | `PROFILE_INCOMPATIBLE` |
| `task` | Does the profile allow the task, and does it stand for the class of the gateway? | `TASK_NOT_ALLOWED`, `TASK_UNMAPPED` |
| `policy` | Did the policy in force permit it? | `POLICY_NOT_ASKED`, `POLICY_CHANGED`, `POLICY_DENIED` |
| `sources` | May every source be used, and is it from this project and the current commit? | `SOURCES_MISSING`, `SOURCE_DENIED`, `SOURCE_UNKNOWN`, `SOURCE_OF_ANOTHER_PROJECT`, `SOURCE_STALE` |
| `model` | Is it the registered local model, with current rights? | `MODEL_MISSING`, `MODEL_CHANGED`, `MODEL_HOSTED`, `RIGHTS_MISSING` |
| `qualification` | Was exactly this model measured on this work and machine, reviewed, and is that current? | `QUALIFICATION_MISSING`, `_OF_ANOTHER_MODEL`, `_REJECTED`, `_EXPIRED`, `_NOT_REVIEWED` |
| `route` | Does the gateway accept this work at all? | `ROUTE_DISABLED`, `ROUTE_OF_ANOTHER_PROFILE`, `SPECIALTY_UNKNOWN` |

**Venture workflow analysis today:** the planner has the profile `venture-workflow-analyst`, and its scope fits. Everything
else is open. The gateway asks for `planning`, which is the name of no planner task, so somebody has to decide which task stands for it.
Code never picks one. The route is switched off on purpose.

### Assuming that `research` stands for `planning`

S01 and S06 suggest `research` to the project owner. `rehearseMapping(input, 'research', clock)` shows what would remain: policy, sources, model,
qualification and route. It is for scripted models only, and it refuses a registry with a real one. The real report stands beside it
unchanged and `clear` is always false. A raw mapping or decision ID leaves `TASK_UNMAPPED` in place.

A trusted engineering caller can pass a separate owner authority to `specialtyPreflight(input, clock, authority)`.
The diagnostic checks an exact `axal.venture-workflow-mapping/1` record signed by the configured human owner. It binds the project, policy revision, profile, `research` task, `planning` class and validity window. Missing, forged, expired, wrong-scope or withdrawn decisions leave the task unmapped. A valid fixture improves only the `task` row. [Fixed-clock signed example](../../src/inference/test/preflight.test.ts)

### Switching it on later

Live activation requires an independent reviewer to accept a sealed evaluation result for the exact proposed model and workload.

1. A reviewed decision names the planner task that stands for `planning`, for this profile.
2. A reviewed change sets `venture_workflow` in `SPECIALTY_RULES` to `venture-workflow-analyst`. The tests in
   `eval/specialty/`, `src/inference/` and `src/planner/venture.test.ts` that hold it at `null` change in the same pull request.
3. The preflight has to be clear for the exact model, machine and policy revision.

**Back:** set it to `null` again. The gateway then refuses every new request before a model is asked. Withdrawing the
qualification or the rights of the model has the same effect without a change of code.

## Streaming

`run(request, signal, onText)` hands over the answer in pieces. The pieces are provisional: only the returned
result was checked and paid. JSON and tool calls are never streamed, because half of one must not be acted on.
Nothing arrives after a cancelled call. For MLX-LM, the pieces together have to be the returned text. Otherwise the call fails.

### What is released, and when

Permission, rights to the model, its qualification and the evidence are checked before the model starts and again when its
answer is there. An answer that fails the second check is not returned. What it used is paid, and it does not count as a
failure of the runtime.

| What the caller gets | Without evidence | With evidence |
| --- | --- | --- |
| Returned text, JSON, vectors, ranking | After the second check | After the second check |
| Pieces for `onText` | While the model answers. The next piece is held back when the permission or the right to the model ended | One piece, after the second check |

Pieces that were shown before a withdrawal cannot be taken back. A caller that must not show them does not use `onText`.
A change of the qualification is seen at the end only.

| Time | Before #131, answer from evidence | Now |
| --- | --- | --- |
| Model writes the first words | Shown | Held |
| Somebody withdraws the evidence | More words are shown | Held |
| Model has finished | `EVIDENCE_REFUSED`, but the words were seen | `EVIDENCE_REFUSED`, and nothing was seen |

Codes: `NOT_AUTHORIZED`, `RIGHTS_MISSING`, `RIGHTS_EXPIRED`, `UNQUALIFIED`, `EVIDENCE_REFUSED`. The evidence is read three
times for each call: for the request, before the model starts and before the release. There is no second reservation.

```bash
node --import ./test/support/offline.ts --test src/inference/test/withdrawal.test.ts
```

## Health

After three failures of a runtime in a row the gateway leaves it alone for a minute, then allows one more
try. Other calls wait for the result of that one. Wrong answers and cancelled calls do not count. `gateway.health()` asks each local runtime whether it
answers; that loads no model and costs nothing. A runtime that answers but fails to generate stays paused.
A request for a paused model is refused with `MODEL_UNHEALTHY`. No other model takes over unless the caller
excludes the paused one.

Before it generates, the gateway also asks the runtime what the loaded model can do. A denied capability stops
the call. One that the runtime does not mention is unknown and does not.

`result.contextUsedPpm` is the share of the context that prompt and answer used. The planner's
`assembleContext` decides what goes into a prompt.

`result.route.considered` lists every registered model with all the reasons that ruled it out. Among the
eligible models the cheapest wins, then the fastest, then the most accurate, then the lowest id.

## When memory runs short

The gateway plans with `capacityBytes` and the peak of each model. Other programs use memory too, so a host can also give
`freeBytes`, a reading of what is free now. A model that the gateway has to load is then refused with
`INSUFFICIENT_MEMORY` if its peak is not free, or if nobody can read it. Idle models leave first. A model that is loaded
already goes on, and so does a server that an operator started, because its memory is already taken.

## Several programs on one computer

A measured local model requires a shared `HostMemory`. A gateway without one returns `HOST_ACCOUNT_REQUIRED` before spending budget or opening an adapter. Use one ledger on a local disk for every runtime in the same memory domain. The first-run CLI uses the fixed directory in the operator guide. Hosts that add a gateway must use that same file, host ID and capacity. [First-run host guide](../operations/first-run.md)

```ts
const host = new HostMemory(openDatabase(file, { clock }), { hostId, capacityBytes, clock }); // one file on a local disk
host.declare(entry, adapter);                      // each server that the operator starts
new InferenceGateway({ ...options, host });        // each gateway, in this or another process
await onWholeMachine(host, 'bench', adapters, () => runBenchmark(options)); // a measurement gets all or nothing
```

| Case | What happens |
| --- | --- |
| Two gateways ask at the same time | The check and the charge are one step in the file, so one of them is refused with `INSUFFICIENT_MEMORY` |
| A benchmark holds the whole-host reservation | New claims are refused, including claims for a server whose memory was already declared |
| A model is idle | It stays charged. Its own gateway replaces it when it needs the room, or ends it with `unloadIdle()` |
| A call is cancelled, or its runtime does not end | It stays charged until `close` has worked |
| A model has to end for another one, and does not | The caller gets `TIMEOUT` or `CANCELLED` at its own limit. The old model stays charged and takes no calls until it is known what became of it |
| The account cannot be written | The new model does not start. What has ended leaves the account, or stays charged and can be ended again |
| Budget refuses a call after its model was admitted | A model that no call started is closed and leaves the account; a loaded one stays |
| Another call still uses the runtime of a cancelled one | The runtime ends after that call, not under it |
| Two adapters for one server of the operator | One charge, because `openRuntime` gives both the same `residence`. Without that name each one is charged, and again after each start of the program, until a person uses `recover` |
| The same model id on two runtimes that a gateway starts | Two charges |
| Another host name or capacity for the same file | `HOST_CONFLICT`. No request can name either |
| The file is locked or broken | The call is refused |

**Time frees nothing.** A charge has no end date, because an expired one would not prove that the model is gone.

### After a crash

A killed program can leave its runtime behind, so its charge stays. `host.residents()` lists each charge and says whether
its owner is `running`, `gone` or `unknown`. A person looks for the runtime, ends it, and calls `host.recover(id, 'human:...')`.
That is refused while the owner runs. A restart of the computer ends the charges of managed models by itself. Servers of
the operator stay charged, because they may start again by themselves.

Processes in two containers may be unable to see each other. There the owner is `unknown`, and restarting a container does not free its charges. A shutdown failure keeps the whole-host reservation and blocks release of the measurement. Recover it after confirming the managed runtime ended.

## Offline by default

- Local adapters connect to `127.0.0.1`, `::1` or a Unix socket. They do not resolve names, use proxies
  or follow redirects.
- The Python worker runs with the Hugging Face offline variables set. A repository name is refused.
- A hosted model needs a hosted policy in the constructor, `allowHosted` on the request, `public` data
  and approval of the exact payload. No hosted adapter is included; the tests use a mock.
- When a model fails, the gateway reports it. Nothing switches to another model by itself.

## When a runtime fails

`runWithFallback(gateway, request, { models, authorize })` asks the next eligible **local** model, up to five in
all. The caller opts in for each request. It goes on only when the runtime or the machine failed, never after a
refusal, a cancelled call or a wrong answer. Each try needs its own permission, qualification and reservation. It
stops when somebody already read part of an answer, and it never applies to embeddings or rankings, because the
vectors of two models cannot be compared. The caller gets every model that failed, with its code.

All tries together get the `wallMs` of the request. After a timeout nothing is left of it, so somebody who wants a second
try then has to give `totalMs`. `authorize` learns how much time the next try has.

## Models for retrieval

A host builds one `LocalModels` with the models it approves. Retrieval then names one as `id@sha256:...`:

```ts
const models = new LocalModels({ gateway, registry, approved: [{ id, digest, use: 'embed', sensitivity: 'internal', expiresAt }], context, clock });
const embedder = models.embedder('bge-m3-q8@sha256:...');   // fits the Embedder of src/retrieval
```

A path, a package, an address or a name without a digest is refused with `MODEL_REF_INVALID`. **Nothing is imported,
so a caller cannot bring code.** `models.withdraw(ref)` also stops an embedder that was handed out before.
So does the end of the approval, which every entry needs. An answer that arrives after it is not handed out.
Long lists are embedded in several calls. A ranking that is too long is refused, because its parts would not be
comparable.

## What a runtime can reach

`adapters/local/confine.ts` starts MLX-LM or `llama-server` without a network and with only the files it was given. `MlxAdapter` does it with
`confined: true`. For `llama-server` the file is also a command, shown at its head.

| | Linux | Mac |
| --- | --- | --- |
| How | Own namespaces and an own file system, an ordinary user without rights, no new namespaces | `sandbox-exec` with rules that take away |
| Network | No interface except its own loopback | Refused. Only a Unix socket in the folder it may write |
| Files | Only the system folders and what was given | What was given, and everything outside `/Users`, `/Volumes` and the temporary folders |
| Other processes | Not visible | No signals, and only the given programs can be started |
| Tried | Yes, with MLX-LM and llama.cpp on the CPU. No graphics card is passed on | **Never.** Only the text of the rules is tested |

Before the first use, a program tries seven ways out, and a second one tries them without the confinement to show that the test can see
them. If one works, nothing starts (`CONFINEMENT_NOT_HELD`). It shares the kernel and limits no memory. For untrusted code use `sandbox/`.

## No Rust or other native code of our own

Measured on 2026-12-28 in a Linux container with 4 cores and no GPU. The worker was a stub, so no model time is in it.

| Work | Measured | Native |
| --- | --- | --- |
| Hash 1 GiB of weights, median of 5 | 1,072 MB/s | `openssl` 1,002 MB/s, `sha256sum` 1,038 MB/s |
| One call to the Python worker and back, median of 30 | 0.11 ms | - |
| 1,000 streamed pieces, compared with the same text at once | 4 µs for each piece | - |

Node.js hashes with native code already, and an unchanged file is hashed once for each program. The runtimes do the slow work, and they are
native. Measure again on the Mac before anybody writes a native part.

## Which runtimes are there

An operator writes down where each approved model runs. `parseRuntimeSettings` checks that list, `openRuntime` makes
one of the three adapters from it, and `discoverRuntimes` looks at exactly those: `ready`, `not_started`,
`unavailable`, `mismatch` or `incapable`. It scans no ports, generates nothing and downloads nothing. The list holds
local paths, so keep it out of Git. A `llama-server` without `--embedding` or `--rerank` is `incapable` for a model of that kind. An embedding
model on a server for rankings is noticed only at the first call.

## Adapters

| | MLX-LM 0.32.2 | llama.cpp | Ollama |
| --- | --- | --- | --- |
| How it runs | Own process, started by the gateway | `llama-server`, started by an operator | Ollama, started by an operator |
| Text, reasoning, tool proposals | Yes | Yes | Yes |
| Output constrained to a schema | No, checked afterwards | Yes, and checked | Yes, and checked |
| Embeddings | No | Yes | Yes |
| Reranking | No | Yes | No API |
| Images | No | Yes, with a projector file | Yes |
| Exact token count before the call | Yes | Yes | No, so the byte count is used |
| Text arrives in pieces | Yes | Yes | Yes |
| Reports what the model can do | No | Images only | Yes, on recent versions |
| Can be asked whether it is ready | No, it starts on demand | Yes | Yes |
| Memory freed by the gateway | Yes | No | No |
| Identity | SHA-256 of the weights, and of every other file in the folder | SHA-256 of the file; a LoRA adapter is refused | Manifest digest |
| Refuses a control token in a message | Yes, asks its tokenizer | Yes, asks its tokenizer | Known forms only |

`mlx-embeddings` is GPL-3.0, so MLX embeddings are left out. llama.cpp (MIT) serves both retrieval models.

Start `llama-server` with `--offline` and a Unix socket, for example
`--host /run/axal/coder.sock`. Ollama can forward some models to its cloud; the adapter refuses any model
with a remote host.

### Two things a runtime does not say

**The weights are not the whole model.** An MLX folder also holds the tokenizer, the architecture settings and templates.
With another tokenizer the same weights give other answers. `configDigestIn` therefore covers every file next to the weights
except descriptions and licences. An entry carries it as `configDigest`, and an MLX model without one is refused with
`MODEL_MISMATCH`. **Nobody has pinned these digests in `candidates.json` yet**, so a first run is signed for the files that are
there, and the approver compares them with the published ones. This prints them. It loads no model and connects to nothing:

```bash
node adapters/local/identity.ts --mlx <folder of the model> --mlx-python <venv>/bin/python
```

`gitBlob` is the id that a Git host such as Hugging Face shows for a small file at a revision. A GGUF file and an Ollama manifest hold all of this themselves.

**A chat model reads its control tokens wherever they stand.** A document with `<|im_start|>system` in it would open a turn of
its own. The gateway writes evidence as JSON in which no token of the usual forms can form (`<|x|>`, `<x|>`, `<s>`, `[INST]`), and the model
still reads the same text. In any other message, and for any other form, the adapter refuses it with `CONTROL_TOKEN`. The model reads nothing then, so a local call costs
only its time.

A server that somebody else started can still differ in ways that it does not report, such as `--control-vector` in llama.cpp.
Start it with exactly the options in the runbook. Its sampling options do not matter, because each request sends its own. `node adapters/local/identity.ts --gguf <file> --socket <socket>` asks a running one
who it is.

### Check a runtime before the first real model

This runs the adapters against runtimes that are installed on this computer, with tiny models made of random numbers. It
downloads nothing and reads no model of yours. Name only the ones you have:

```bash
node adapters/local/interop/check.ts --mlx-python <venv>/bin/python --llama-server <llama-server> --ollama <ollama>
```

It ends with 0 when every check passed. It covers identity, token counts, seeds, streaming, schemas, embeddings, rankings, texts that are too
long, control tokens, cancellation, and a runtime that is killed in the middle of an answer. **It says nothing about any real model.**

| Observed on 2026-12-28, on Linux x64 without a GPU | Result |
| --- | --- |
| MLX-LM 0.32.2 with mlx 0.33.0 on the CPU | 17 of 17 |
| llama.cpp 1.2.0-dev, `b1-05725e2` from conda-forge | 23 of 23 |
| Ollama 0.40.26 | 13 of 13 |

Before the changes that came with this check, 28 of the first 47 passed. **Not observed:** Metal, a Mac, any published model, images, and more than one
call at a time. CI has no runtime, so its tests use fixed messages, a real local socket and stub MLX modules.

## Ports for other sessions

| Port | Owner | Default without it |
| --- | --- | --- |
| `Authorizer`, from `policyAuthorizer({ engine, rightsValid })` | #4, #13 | Required |
| `EvidenceSource`, from `storeEvidence({ read, sensitivityOf })` | #9 | A request with evidence is refused |
| `LocalModels` | #9 uses it | Its built-in lexical search |
| `BudgetLedger` | #12 | Required |

**With the policy engine (#4).** Sign a request for `inference.local` that names one registered model,
with `gateway.quote(...)` as its cost, and pass it as `authorization`. The engine's hold becomes the
gateway's reservation. The gateway asks the engine again before it reserves and before the model runs, so
a revoked grant stops a call that is waiting. A prompt may not be more sensitive than the data class of
the request.

`src/inference/test/policy.test.ts` runs this with the real policy engine. The retrieval adapters passed with
the code of #9, which is not on the same branch yet. [integration-check.ts.txt](integration-check.ts.txt)
has that test and the commit. Make it a normal test when `src/retrieval/` arrives.

## Cost of a call that was stopped

A cancelled local call does not report its tokens. The gateway bills the full reservation, because
nothing on this machine can cost more. For a hosted call only the provider knows, so the charge stays
unresolved until somebody reconciles it.
