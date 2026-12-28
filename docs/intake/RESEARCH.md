# Bounded research with one or several readers

Splits the questions of one read-only task between readers, holds them to one budget, and merges only what
they can prove. This implements [issue #22](https://github.com/AxalNetwork/model/issues/22).

**Keep one reader.** No real comparison has been run, so nothing shows that more of them help.

## How a run works

1. `planResearch` needs a research task that writes nothing and a decision granting `research.read`. Questions
   are grouped by facet: architecture, evidence or tests. If two groups overlap, one reader gets them all.
2. One, two or three readers have the same total budget. A tenth is kept for merging and the rest is divided evenly. Three readers need
   questions on all three facets.
3. `runResearch` freezes the commit, the index generation and the withdrawals. A change to any of the first two
   discards the result. Each reader gets its own grant,
   slice, scratch space and stop signal. It can search and report. It cannot start another reader.
4. A step holds the most it can use before it runs. If its real use never arrives, the hold counts in full.
5. Only a failure marked retryable is tried again, up to the task's `maxAttempts`, from the same slice.
6. `merge` reads every citation again under the rights of that moment and the lanes of its own question, and
   drops what it cannot confirm.

Repeated findings are joined, and copies of one passage count as one source. A finding only one reader made is
kept and marked. Open disagreements, and high-risk questions with a dispute or no answer, go to a person. The
result is always `unreviewed`: agreement between readers is not proof. A person is also asked when a reader cites
a source against its own finding, and when a high-risk question gets a true quotation about something else.

## Comparison

`compare` enables more readers only if at least 30 tasks were measured, quality is not worse by more than
the declared margin, the declared target is met, and nothing was stale, unauthorized, over budget or unpaid. It
works out overruns from the figures and refuses missing or impossible ones.

| Simulated, 36 paired tasks | One reader | Two readers |
|---|---|---|
| Supported answers | 132/144 | 142/144 |
| Distinct evidence | 96 | 102 |
| Repeated findings | 0 | 0 |
| Review time for each task | 120 s | 128 s |
| Slowest 5% of tasks, from | 103 s | 65 s |
| Cost, including thrown-away work | 501,832 | 453,134 |
| Of which thrown away | 39,757 | 5,578 |

**These figures are not evidence for two readers.** Speed, price, faults and review time are invented. The gap
comes from two of those choices. A reader that times out or fails twice loses its whole report, and a lone
reader then loses all four answers. Every step also sends again what was read before, which costs a long
session more. The gate returned `keep_one`, as it does for any simulation.

Search, citation checks, budgets and merging in the simulation are the real code, on synthetic documents.
Tasks reuse 41 questions, so they are not independent.

```bash
node src/research/test/simulate.ts
```

`benchmark` runs the same comparison on tasks you supply, one reader against two or three specialists: equal questions, evidence,
model and total budget, the order changing with every task, one uncounted run first, and answers that no reader sees.

- **Pins.** Commits, the current commit, index, withdrawals, the reader's rights, model, policy, gate and questions are recorded and read again before and after every run. If one
  changes, there is no result. `pinsDigest` lets somebody else repeat the run.
- **Lost readers.** Failed, timed-out, over-budget and cancelled readers are counted, with their cost. Their questions count as not answered.
- **Question by question.** `questions` says how many both sides got right, only one reader, only the specialists, or neither, with an
  exact sign test. Questions of one task are related, so the decision rests on the 95% interval over tasks.
- **No help from the first side.** Search answers are not cached. A model must be emptied through `reset`, or the result stays simulated.

On 26 December 2026 it ran on 208 development questions about StudioOS, with a reader that only repeats what the search quotes:

| Real search, no model | One reader | Two readers | One reader | Three readers |
|---|---|---|---|---|
| Tasks | 51 | 51 | 52 | 52 |
| Right answers | 89/204 | 89/204 | 92/208 | 92/208 |
| Questions that only this side got right | 0 | 0 | 0 | 0 |
| Distinct evidence | 93 | 93 | 95 | 95 |
| Median time for a task | 3.0 s | 3.0 s | 2.7 s | 2.8 s |
| Slowest 5% of tasks, from | 5.6 s | 5.2 s | 5.7 s | 5.1 s |

A second run on 27 December, after the changes for documents, gave the same answers on every question.

Four runs shared one machine, so the times are only good for comparing the two sides of a pair. Splitting the questions changes no
answer by itself. Whatever more readers are worth would have to come from the model. The gate returned `keep_one` both times. It always
does for a reader without a model. A result counts as measured only with the digest of the weights, with `reset`, and if no findings came
without output tokens. Tasks that could not be split are left out before either side runs and counted in `downgraded`.

| Real evaluation | State |
|---|---|
| Paired comparison with a local or hosted model | Unavailable: no model ran in this environment, and paid calls are not allowed |
| Review time by real reviewers | Unavailable |

## Known limits

- A reader runs in the same process. It gets no write handle, but only a sandbox can stop hostile code.
- Citation checking accepts quotations and near-quotations. A true paraphrase is dropped and shows in `rejected`.
- `Meter` limits one run. The task ledger from issue #12 should hold the whole task budget around it.
- When a reader is stopped, its unfinished findings are lost.
- Whether a quotation fits its question is judged by shared words, words of the same meaning and the kind of answer. A near miss can pass.
