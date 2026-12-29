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

Repeated findings are joined. `distinctSources` counts one document, the same bytes under another name, and a passage copied word for word as one, however
each was cut. A text that retells another in its own words still counts, so the number is an upper bound and no proof of independence. A finding only one reader made is
kept and marked. Open disagreements, and high-risk questions with a dispute or no answer, go to a person. The
result is always `unreviewed`: agreement between readers is not proof. A person is also asked when a reader cites
a source against its own finding, when a search refused because the sources contradict each other, and when a high-risk question gets a true quotation about something else.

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

### Contradictions, repeated work and completeness

On 27 December 2026 the 208 of 210 open questions about two invented venture studios that fill whole tasks were run, four to a task. Nine of them
have sources that contradict each other. Only a report that shows the contradiction is right there. `spread` mixes subjects, and `near` keeps a task to one part
of the studio, where two readers are most likely to do the same work.

| Quoting reader, invented prices and speeds | Right | Tasks all right | Contradictions shown | Wrongly called one | Distinct evidence | Repeated | Cost | Slowest 5%, from |
|---|---|---|---|---|---|---|---|---|
| Set A spread, one reader | 49/108 | 1/27 | 3/6 | 0 | 23 | 0 | 349,124 | 29 s |
| Set A spread, two readers | 49/108 | 1/27 | 3/6 | 0 | 23 | 0 | 317,482 | 14 s |
| Set A near, one reader | 49/108 | 4/27 | 3/6 | 0 | 23 | 0 | 348,859 | 29 s |
| Set A near, two readers | 49/108 | 4/27 | 3/6 | 0 | 23 | 0 | 317,243 | 14 s |
| Set B spread, one reader | 54/100 | 3/25 | 1/3 | 2 | 29 | 0 | 345,343 | 30 s |
| Set B spread, two readers | 54/100 | 3/25 | 1/3 | 2 | 29 | 0 | 306,525 | 15 s |
| Set B near, one reader | 54/100 | 0/25 | 1/3 | 2 | 26 | 3 | 340,678 | 30 s |
| Set B near, two readers | 54/100 | 0/25 | 1/3 | 2 | 26 | 3 | 304,519 | 15 s |

No question was right on one side only. Two readers find nothing more, miss nothing more and repeat nothing more. Cost and time are lower because the invented
model sends everything again with every step and both readers work at once, so they say nothing about a real one. Most tasks are incomplete because the
search does not find the answer, and that is the same for any number of readers. A gate also stays shut if several readers show fewer contradictions than one.

```bash
node src/research/test/venture.ts
```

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
