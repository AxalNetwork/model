# Regression checks

Compares a baseline with a candidate on fixed synthetic workloads (#23). Import from `eval/regression/index.ts`.

```sh
node --test "eval/regression/test/*.test.ts"             # exact checks and decision rules
node eval/regression/measure.ts --out receipt.json       # adds 20 timed samples per cell
```

## Workloads

| Area | What is counted | Seeded defects |
| --- | --- | --- |
| Bundle | Critical-path files and brotli bytes | A lazy page that becomes eager |
| TypeScript | Type instantiations, errors, cold and warm time | A type explosion |
| API fan-out | Requests, sequential round trips | One request per row, a waterfall |
| D1 | Statements, rows, full scans, migrations | Missing index, one query per row |
| Queue | Attempts, lost jobs, delays | Retrying bad input, no backoff, no retry |
| Agent | Model and tool calls, effects after a halt | Ignoring the halt, no step limit |
| Authorization | Wrong allows and refusals over every combination | Expired grant, other project, over-refusal |
| Dependencies | Drift, integrity, advisories | Vulnerable version, replaced content, no integrity |
| Prompt | Escaped instructions, length, lost question | No escaping, no bound |
| Retrieval | Missed questions, answers without evidence, quotes of closed sources, recorded refusals | Outdated rights, code only, never says "I do not know", refuses another question, no longer says where to look |
| Diagnosis | Wrong causes, guesses without evidence | Ignoring the base, ignoring failed reads |
| Gateway | Unqualified answers, invalid answers, repeated runs | Any specialty, no schema, a new key on repeat |
| Policy | Wrong allows and refusals, before and after a withdrawal | Remembering a permission, refusing folders |
| Cost | Repeated runs, unknown charges booked as free, overspend | Three workers that report wrongly |
| Memory | Lessons that are missed, lessons served after a withdrawal or a code change | Remembering an answer, asking about old code, trusting everybody, looking in the wrong place |
| Connector | Missing lists, names outside the profile, failures shown as empty, answers after a stop, requests, size of the tool list, writes | Hiding failures, remembering, opening the whole account, offering every tool, asking twice |
| Engine | SQL statements and prompt bytes of one request, and their growth over 40 requests | Rereading history, sending every document |
| Financial | Wrong amounts, repeated or lost payments, unheld unknowns, old readers that break | 14 mutants in `financial/mutants.ts` |

The rows from Retrieval to Engine run the real modules of this repository. There the seeded defect is a caller or a
part around the module, so these rows notice when a module or its use changes. The retrieval and diagnosis cases are
public and were used for development. They show regressions and say nothing about quality on unseen cases.

**One refusal is accepted by name** (`a15`), and nothing uses that exception now. The source has other words than the question, and
the owner accepted that the search refused it. Since `bea6f99` the search answers it with its source. A test fails if it is refused again, so
the exception cannot hide a step back. It covers no other question. Any other missed question, and any answer without evidence, breaks its budget.

**Diagnosis** runs all six opened case sets in `fixtures/diagnosis/`, 240 cases. Session 06 made the last two, and a second
reader labelled those 80 again. `diagnosis/` holds the second labels, and a test compares the classifier with both readers.
The two readers disagree on 2 cases, and the second called 17 arguable. Those are counted but not required. No person has
reviewed any label, and the rules were written after these sets were opened, so a full score here is expected.

`node:sqlite` stands in for D1 and all other services are in-process. Local time is not production latency.

## Decisions

Budgets are in `budgets.json` and are set before a run. `source` tells a StudioOS budget from our own proposal.
A metric without a budget is refused.

- **Exact** metrics compare directly. A ceiling applies even without a baseline.
- **Timed** metrics need 20 samples per side. The whole 95% interval of the ratio of medians must be
  above the 25% noise band to count as slower, and below it to count as fine. Otherwise it is `inconclusive`.
- Too few samples, failed runs, no baseline, or a baseline from another environment give `unavailable`.
- An advisory snapshot older than seven days gives `unavailable`, not "no advisories".

| Verdict | Meaning |
| --- | --- |
| `block` | A high or critical budget is broken |
| `unavailable` | Something could not be compared |
| `review` | A lower budget is broken or a time is inconclusive |
| `pass` | Everything is inside its budget |

## Financial fixture

The oracle does not use the code it judges. It has amounts worked out by hand and a second calculation method.
Amounts are integer minor units: USD 2 digits, JPY 0, KWD 3. Rounding is half to even. The caller is stopped
at four points around the payment and then replayed: exactly one payment must exist, and if the provider
cannot say what happened the payment is held. Each migration step must still run the old version's statements.

If any part of this oracle is removed, a mutant survives, and a test proves that. `UNCOVERED` lists what
no check reaches and is part of every receipt. A mutation score is about these seeded defects only.

## Recorded run

`receipts/2026-12-27-main.json` is for `main` at `bea6f99`, with a clean tree. All 58 seeded defects are found, all 37 critical ones block, and none of
the 17 controls raises an alarm. All timed control cells are inside their budget, and the known slowdown is over it, cold and warm. The full check at
this commit ran 1569 and 629 tests in two groups, and skipped none.

- **Commands:** `npm run check` with `AXAL_REQUIRE_PYTHON=1`, its tests in two groups at once, and then alone `node eval/regression/measure.ts --out receipt.json`.
- **Machine:** one shared Linux container with 4 processors and Node 22.24. Times say something about this container only. Nothing ran on Node 24 or on a Mac.

`receipts/2026-12-27-integrated.json` is for the joined branch of the sixth wave. All 58 seeded defects are found, all 37 critical ones block,
and none of the 17 controls raises an alarm. In the timed part, one control cell (the warm type check) is inconclusive: its band was
wider than the budget. The other control cell is inside, and the known slowdown is over budget, cold and warm.

`receipts/2026-12-26-integrated.json` is for the integration branch with memory, connector and holdout service, and
`receipts/2026-12-26.json` for the branch before it. Each names its commit. All budgets hold and all seeded defects are found.

`receipts/2026-12-24.json` is older than the rows from Retrieval to Engine. It holds all samples of one run by the
author, on an otherwise idle container.
The control stayed inside the band and the type explosion was over budget, cold and warm.
An earlier run on a busy machine was inconclusive for one control cell and for a milder slowdown's cold
cell. The seeded slowdown was then doubled, so this run does not show that small slowdowns are detected.
