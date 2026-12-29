# Decision memo: how to close a capability gap (#24)

**Status:** draft, without measurements. **Decision today: train nothing and buy nothing.** No local model
has been run, so there is no gap to close yet.

## Order of the options

| Option | Try it when failures are mostly | Cost and risk | Evidence before it is chosen |
| --- | --- | --- | --- |
| 1. Retrieval | Missing facts, missing or wrong citations | Low. Reversible, no new rights for public code | Higher pass rate on the same cases with only retrieval changed |
| 2. Tools | Not reproduced, tests could not run | Low. New tools need a policy review (#13) | The same, with only the tool set changed |
| 3. Another open model | Wrong cause, bad patch, defect missed | Medium. New rights decision and full comparison | A `replace` decision on the qualification split |
| 4. Hardware | Timeouts, refused for memory | High. A purchase cannot be undone cheaply | Measured contention, and a cost below moving builds |
| 5. Narrow adaptation | The same model failures after 1 to 3 | Highest. Rights, leaks and regressions | Everything in the next section |

`gapsByLever` sorts the failures of a report into these options. It shows where to look first and is not a
diagnosis. Change one thing at a time, or the comparison cannot say what helped.

## Conditions for even proposing adaptation

`adaptationBlockers` returns what is missing. All of these are missing today:

- a measured gap that remains after retrieval, tools and models were tried;
- a decision with the action `rights.train` for every source. Permission to read or index a document is
  not permission to train on it;
- a held-out split that the training data never touched;
- a known cost, and a separate approval by a person.

An empty list allows a person to discuss the proposal. It does not start or approve a training run, and
nothing in this repository can start one.

## Next evidence

Run the benchmark in [docs/hardware](../hardware/README.md), then the development split of #5 with one model and
two retrieval settings. That is the cheapest experiment that could change this memo.

## What exists, and what is missing, for each option

As of 28 December 2026. "Draft" means written and not reviewed. No row holds a measurement of a model.

| Area | Exists | Missing |
| --- | --- | --- |
| Data and rights | Six separate uses in `src/intake`, check of a proposed set in `eval/dataset` (#255) | Any source with a decision for `training`. Venture data with rights (#3) |
| Supervised fine-tuning | `adaptationBlockers`, `eval/dataset` | A measured gap that cheaper options leave, a cost, an approval |
| Retrieval and reranking | Lexical search on main, reranking as a draft (#215) | A comparison on real everyday questions (#134) |
| Learning to use tools | Form and check of tool examples (#255), measured tool choice (#64, #223) | Recorded, reviewed calls of real clients |
| Distillation | Decision about the teacher model is checked (#255) | A teacher whose terms allow it, and that decision |
| Quantization | Pinned in each comparison, losses case by case as a draft (#256) | A run of both copies on an approved machine (#214) |
| Independent holdout | Tools for sealed sets as a draft (#5, #219) | A set written and accepted by independent people |
| Regressions of a model | Losses across versions as a draft (#256) | A first accepted version to compare with |

The missing parts are decisions, people and runs. Code cannot supply them.
