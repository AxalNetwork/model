# Rehearsal: from a question to a checked answer

One command takes an invented product through every part that a real answer would need (#141). The model is a script. All people,
keys, measurements and decisions are invented, and nothing is kept. It says nothing about the quality of any model.

```bash
node test/integration/rehearsal.ts
```

It needs no network and removes its folder at the end. `--json` prints the full receipts.
One Cloud sample took 9.50 s with 235,552 KiB peak process RSS on Node 22.24.0 and 6.37 s with 268,592 KiB on Node
24.24.0. These timings and memory readings cover the synthetic process.
The ordinary command, `npm run ask`, has no model and cannot reach any of this. A test holds that.

## What runs

| Step | Real part | Invented |
| --- | --- | --- |
| Snapshot | Mirror, manifest, code graph, workflow trace, index | The product: a page, a route, a sponsor check, a D1 read |
| Research | Intake, rights for each use, chunks, standing of a document | An approved note and a later draft that says something else |
| Answer without a model | `askStudio` (#93) | |
| Evidence | Search, checks of the route, `selectContext` (#140) | |
| Permission | Policy engine with signed requests, evidence read again by the gateway | Keys and people |
| Model | `ModelAdmission` (#139), gateway, ledger | The measurement, its review and decision, and the answers |
| Check | `checkAnswer` for each part of the question | |

The model proposes claims. Each one has to quote a passage that it was given, and the passage has to be readable at that moment. What fails is counted by
reason in the receipt, and its text is not repeated. A question never reaches the model
when it, or one of its parts alone, needs a live observation or has sources that disagree.

## Transcript at `10da327`

```text
Everything here is invented, and the model is a script.

Question: Who may read the deal status with GET /api/deals/1/status, and how many sponsors must confirm a deal before release?
ANSWERED
  - Only a sponsor of the deal may read its status.
    "Only a sponsor of the deal may read its status." cloudflare-worker/src/routes/deals.ts, L5
  - Two sponsors must confirm a deal before release.
    "Two sponsors must confirm a deal before release." src_8e5ec1935b9ee7f, L5
Held back: 1 passage (source_is_draft)
Without a model: abstained (WEAK_EVIDENCE)
Budget: settled, 1 call(s), 725 micros, 634 in, 91 out
Steps: baseline abstained 0 > evidence found 8 > selection complete 8 > model completed 2 > check kept 2
Receipt: sha256:1cfc96e6df4f

Question: Who may read the deal status with GET /api/deals/1/status, and how long is a released deal kept?
PARTIAL (PART_OF_THE_QUESTION_IS_OPEN)
  - Only a sponsor of the deal may read its status.
    "Only a sponsor of the deal may read its status." cloudflare-worker/src/routes/deals.ts, L5
Held back: 1 passage (source_is_draft)
Without a model: abstained (WEAK_EVIDENCE)
Budget: settled, 1 call(s), 699 micros, 650 in, 49 out
Steps: baseline abstained 0 > evidence found 8 > selection complete 8 > model completed 1 > check kept 1
Receipt: sha256:8f81b42e35aa

Question: Is the deal status route deployed right now?
REFUSED (NEEDS_LIVE_OBSERVATION)
Without a model: abstained (NEEDS_LIVE_OBSERVATION)
Budget: none, 0 call(s), 0 micros, 0 in, 0 out
Steps: baseline abstained 0
Receipt: sha256:b569edd92548

After the note was withdrawn and the host restarted:
Question: Who may read the deal status with GET /api/deals/1/status, and how many sponsors must confirm a deal before release?
PARTIAL (CLAIMS_NOT_SUPPORTED, PART_OF_THE_QUESTION_IS_OPEN)
  - Only a sponsor of the deal may read its status.
    "Only a sponsor of the deal may read its status." cloudflare-worker/src/routes/deals.ts, L5
Held back: 1 passage (source_is_draft), 1 claim (quote_not_in_source)
Without a model: abstained (WEAK_EVIDENCE)
Budget: settled, 1 call(s), 752 micros, 661 in, 91 out
Steps: baseline abstained 0 > evidence found 8 > selection complete 8 > model completed 2 > check kept 1
Receipt: sha256:7b489c257f3c
```

The same command gave the same receipts on Node 22.24.0 and 24.24.0. The offline answer, authorization recheck and
claim-check changes are present in main through #155, #157, #210 and #264. See the [integration matrix](SESSION-MATRIX.md)
for the remaining acceptance evidence.

## With a runtime in a process of its own

The same question can go to an installed runtime with a model made of random numbers. Such a model cannot answer, so the right end is a
refusal that shows nothing and is paid once.

```bash
node test/integration/rehearsal-runtime.ts --llama-server <llama-server>
node test/integration/rehearsal-runtime.ts --mlx-python <venv>/bin/python
```

Observed on 2026-12-28 on Linux without a GPU, with llama.cpp `b1-05725e2` and with MLX-LM 0.32.2 (mlx 0.33.0). The tests in
`rehearsal-runtime.test.ts` need no runtime. They start the worker of this repository with invented MLX modules:

| What happens to the process | Result |
| --- | --- |
| It answers | The same checked claims as from the script, one settled call |
| It makes something up | Held back, and its words appear nowhere |
| It dies in the middle of the answer | `MODEL_ADAPTER_UNAVAILABLE`, nothing shown, the most that was reserved is charged. The next question starts another process |
| It never ends | `MODEL_TIMEOUT`, the process is gone, the most that was reserved is charged |
| A note is withdrawn while it writes | `MODEL_EVIDENCE_REFUSED`, nothing shown, one settled call |
| The tokenizer on the disk is changed and the model is loaded again | `MODEL_MODEL_MISMATCH`, no question reaches the model |
| The model was unloaded | It is loaded again for the next question |
| The question holds a control token | `MODEL_CONTROL_TOKEN`, no question reaches the model |

## When it stops

| Reason | Look at |
| --- | --- |
| `SNAPSHOT_*`, `RIGHTS_DENIED`, `PROJECT_MISMATCH`, `NEEDS_LIVE_OBSERVATION`, `CONFLICTING_EVIDENCE` | #93, #7, #8, #9. See the [questions guide](../operations/questions.md). No call was made |
| `GRAPH_OF_ANOTHER_COMMIT`, `MANIFEST_CHANGED`, `WINDOW_TOO_SMALL`, `MANDATORY_EVIDENCE_MISSING`, `COUNT_UNKNOWN` | #140. See the [context guide](../operations/context.md). A missing D1 binding is a `COUNT_UNKNOWN` |
| `MODEL_NO_ELIGIBLE_MODEL` | #139. Ask `ModelAdmission.report()` and see the [admission guide](../operations/admission.md) |
| `MODEL_NOT_AUTHORIZED` | #4. The grant, its data class, a stop of the project, or money that the policy engine could not hold (#12) |
| `MODEL_EVIDENCE_REFUSED` | #131, #9. A passage was withdrawn while the call was running |
| `MODEL_ADAPTER_PROTOCOL`, `MODEL_OUTPUT_INVALID` | #11. The call is billed, and nothing else is tried |
| `CLAIMS_NOT_SUPPORTED` | #132. The reasons are under "Held back" |
| `PART_OF_THE_QUESTION_IS_OPEN` | The evidence, not the program |
| Budget `unresolved` | #12. Reconcile it before the next question |

## Not complete

Every receipt lists the issues without which this is no verdict about the whole: `outstanding`.

| Issue | State here | What is still open |
| --- | --- | --- |
| #93 | Uses pull request 155 at `d99d776b94` | It is not in `main` |
| #131 | Uses pull request 210 at `86185e14f4`, which contains 197 and 157. Withdrawal of a source, of the admission and of the project during a call is tested, with one settlement each. No text leaves the gateway before its release, and none after a withdrawal | It is not in `main`. Plain text from the gateway is released, but its claims are not checked. Only `ask` does that |
| #132 | Uses pull request 194, which is in `main`, and pull request 264 at `75526409f8`. A claim about "an investor" with a quotation about "a sponsor" is held back in all four forms that are tested: a sentence, a block comment, a quotation that keeps the `//` of its comment, and one that ends with a semicolon | Pull request 264 is not in `main`. Other forms are not tested here, and the issue is open |

Two approved notes that give another length for the same year (#221) stop the answer before any call. This is one form of that question, and no result about #221 as a whole.

Also open, and not replaced by this:

- **A real device and a real model.** The memory above is that of the test program. A real runtime was started only with random numbers, as described above.
- **An independent review.** The author wrote the parts, the scripts and the expectations.
- The rehearsal splits a question at ", and how/who/what/which/when", because the check judges one question at a time. Other compound questions are not split.
- The reader and the task use two synthetic project names, one for the index and one for the policy.
