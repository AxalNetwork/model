# Model portfolio and next hardware validation

**Proposal of Session 06, not reviewed and not approved.** No model has been run, so nothing here says that a
model is good. It says what is worth trying first and what would change the choice. **It recommends no purchase.**

## What we know and what we do not

| Known, from pinned files | Unknown until a real run |
| --- | --- |
| File sizes, architectures, published context | Whether an answer is right |
| Which architectures the pinned runtimes list | Whether the runtime really loads them |
| License text or tag | Whether a person allows the use |
| Memory need, calculated | Memory need and speed, measured |

Memory and speed in [MATRIX.md](../hardware/MATRIX.md) are calculated. They decide what to try, never what to buy.

## Models to try

| Role | First | Compare with | Why this pair |
| --- | --- | --- | --- |
| Code, planning and review | `qwen3-coder-30b-a3b` | `qwen3.8-27b`, `gpt-oss-20b` | A coding model against a newer dense one and a smaller one |
| Diagnosis, CI analysis, extraction, screenshots | `qwen3.5-9b` | The rules in the planner, without a model | A model must beat doing it without one |
| Search | `qwen3-embedding-0.6b`, `qwen3-reranker-0.6b` | The built-in word search | The same |
| Check of the choice | `qwen2.5-coder-32b` | | An older dense model that shows whether the newer ones earned their place |

`qwen3.6-35b-a3b` waits until the first round shows that the 30B model is close but not good enough.
`qwen3-coder-next` stays out: at 4 bits it does not fit the 64 GB tier. One model may serve several kinds of work, but
[each kind needs its own result](STATUS.md). Venture workflow now has public cases in `eval/specialty/`, but no sealed set and no result, so a person does it.

## Order of work

Each step has a condition for stopping, so that a bad answer costs little.

| Step | Do | Needs | Stop if |
| --- | --- | --- | --- |
| 1. Inventory | `node bench/hardware/inventory.ts` on the existing Mac | Access to that Mac | It has less than 24 GB. Then only the 9B model and search can be tried |
| 2. Rights | A person decides on the exact files of the first models | An owner | A license or conversion is refused |
| 3. Does it load? | One 8k round of `bench/models/run.ts`, without a build | Steps 1 and 2, files put there by the operator | Files or template differ, or memory swaps |
| 4. Is it steady? | Three rounds at 8k and 32k, with and without a build | Step 3 passed | Less than 20% of memory stays free, or calls fail |
| 5. Is it right? | The 60 development cases of #5, three times each | The owner's pack and the reviewed sandbox | A critical case fails, or no kind of work beats its comparison |
| 6. Does it hold? | The 100 qualification cases, once, against a frozen manifest | An independent person accepted the cases | Any gate fails |

Steps 3 to 5 may be repeated with another model. Step 6 may not: a second look at those cases spoils them.

Step 1 alone settles which rows of the matrix matter. It needs no model, no rights decision and no money.

## What each step has to record

Every row of the [scorecard](README.md#scorecard), the exact weights, runtime and template digests, the machine
profile, the temperature and seed, and the energy source. A missing number stays missing.

## When new hardware may be discussed

Only when all of these are measured on the existing machine:

- a model passed step 5 for at least one kind of work;
- memory or waiting time is what limits accepted work, and not the quality of the answers;
- running builds at another time or on another machine does not remove that limit;
- the cost of an accepted task, with review time, is known for the present setup.

Until then the question has no answer, and the calculated speeds must not be used as one.
