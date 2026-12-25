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
