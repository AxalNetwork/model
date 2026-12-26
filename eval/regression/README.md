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
| Retrieval | Missed questions, answers without evidence, quotes of closed sources | Outdated rights, code only, never says "I do not know" |
| Diagnosis | Wrong causes, guesses without evidence | Ignoring the base, ignoring failed reads |
| Gateway | Unqualified answers, invalid answers, repeated runs | Any specialty, no schema, a new key on repeat |
| Policy | Wrong allows and refusals, before and after a withdrawal | Remembering a permission, refusing folders |
| Cost | Repeated runs, unknown charges booked as free, overspend | Three workers that report wrongly |
| Engine | SQL statements and prompt bytes of one request, and their growth over 40 requests | Rereading history, sending every document |
| Financial | Wrong amounts, repeated or lost payments, unheld unknowns, old readers that break | 14 mutants in `financial/mutants.ts` |

The rows from Retrieval to Engine run the real modules of this repository. There the seeded defect is a caller or a
part around the module, so these rows notice when a module or its use changes. The retrieval and diagnosis cases are
public and were used for development. They show regressions and say nothing about quality on unseen cases. One
question of the retrieval set is answered although it should not be; that known fault is the ceiling of 1.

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

This run is older than the rows from Retrieval to Engine.

`receipts/2026-12-24.json` holds all samples of one run by the author, on an otherwise idle container.
The control stayed inside the band and the type explosion was over budget, cold and warm.
An earlier run on a busy machine was inconclusive for one control cell and for a milder slowdown's cold
cell. The seeded slowdown was then doubled, so this run does not show that small slowdowns are detected.
