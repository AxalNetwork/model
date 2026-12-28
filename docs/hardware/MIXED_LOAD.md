# Mixed work on one computer: refuse at once, or wait? (#144)

**Every number here is simulated.** No model ran. The gateway, its memory governor, the account of the host and the
ledger are the real ones. The speed, size and success of the models are assumptions, written at the top of
`bench/models/mixed.ts` before the first run. So the tables compare two ways to admit work under these assumptions.
They say nothing about the speed of a Mac.

## Result

**Keep the immediate refusal that is in force.** A short queue gets more work done in total, but with a build on a
machine with 64 GB it takes the place of nearly all interactive work.

Queue against immediate refusal on `m5-pro-64`, three traces (seeds s1, s2, s3), one simulated hour each:

| Callers | Build | Accepted tasks | Interactive answers accepted, each trace | Cost per accepted task |
| --- | --- | --- | --- | --- |
| 1 | no | +12 % to +16 % | 48 → 48, 52 → 52, 48 → 48 | -13 % to -10 % |
| 2 | no | +14 % to +17 % | 97 → 96, 93 → 93, 88 → 88 | -20 % to -9 % |
| 4 | no | +15 % to +18 % | 184 → 182, 160 → 174, 141 → 149 | +0 % to +18 % |
| 8 | no | +17 % to +17 % | 230 → 223, 228 → 222, 230 → 222 | +58 % to +111 % |
| 1 | yes | +12 % to +17 % | 36 → 34, 39 → 37, 31 → 30 | -13 % to +23 % |
| 2 | yes | +9 % to +15 % | 79 → 49, 69 → 42, 53 → 36 | +7 % to +10 % |
| 4 | yes | +0 % to +8 % | 142 → 8, 106 → 12, 91 → 8 | -21 % to -9 % |
| 8 | yes | +4 % to +10 % | 156 → 13, 182 → 12, 154 → 14 | -15 % to -11 % |

- **The gain is mostly index work.** It comes in bursts of twelve, and without a queue most of a burst is refused.
- **The loss is interactive work.** With a build, the large and the small model do not fit together. The queue keeps the
  place for a long reasoning task after a minute of waiting, and a question that waits longer than 30 seconds is lost.
- **More is not cheaper.** With 8 callers and no build, each accepted task costs far more, because models are loaded and
  answers run past their deadline more often.
- A queue that reserves room for interactive work may do better. It was not built, because these limits would then
  be fitted to three made-up traces. First measure real durations.

## What is compared

| | Immediate, in force today | Queue, experiment |
| --- | --- | --- |
| No room | Refused, the caller may try again | Waits, at most 64 pieces and 24 for each task |
| Order | First come | The task that got the least time, then the earliest deadline |
| Too late | Not checked | Refused as soon as the work cannot end in time |
| Big work | Can be kept out forever | After 60 s without memory, nothing else that needs memory starts first |
| Permission, rights, price, budget | Checked at the start | Checked at the start, after the wait |
| Model | The pinned one | The pinned one. If its settings changed during the wait, the work is refused |

The queue is in `bench/models/mixed-queue.ts`. Nothing in `src/` uses it.

Work: questions, bursts of embeddings, ranking, long reasoning and index work for each caller. A build takes 8 GB and
makes each call slower. Models may use 80 % of the memory, less the system and the build. The embedding and ranking
servers run all the time and are counted once.

Each report accounts for every piece of work. In all runs no reservation stayed open, none was settled twice, no memory
stayed charged for a model that was gone, and no call was lost because its model was unloaded. An unload that hangs,
unreadable memory, a machine that swaps, a failing runtime and an expired permission are covered by
`bench/models/test/mixed.test.ts`.

## Run it again

It takes one to two minutes, calls no model and needs no approval. The same seed gives the same report.

```bash
node bench/models/mixed-run.ts --host m5-pro-64 --seed s1
```

`--callers 1,2,4,8`, `--build yes`, `--minutes 60` and `--json` (with every single outcome) are optional.

## What a real measurement needs

1. An authorized run of `bench/models/run.ts` on the machine, which gives real loading times, durations and memory.
2. These numbers in place of the assumptions, and the same comparison again. It is then a projection from measurements.
3. A replay with real models, with and without a build, and a review by somebody else, before any default changes.

## All results for seed s1

A percentile is `unknown` when fewer than five observations lie beyond it.

**m5-pro-64: simulated, not measured**

| Callers | Build | Admission | Accepted | Per hour | interactive | embedding | ranking | reasoning | indexing | Interactive first text, p95 | Peak memory | Unloads | Cost per accepted |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | no | immediate | 209 of 267 | 146.3 | 48/58 | 114/124 | 29/31 | 3/6 | 15/48 | unknown | 43 of 49 GB | 3 | $0.039 |
| 1 | no | queue | 243 of 267 | 170 | 48/58 | 117/124 | 29/31 | 3/6 | 46/48 | unknown | 43 of 49 GB | 3 | $0.034 |
| 2 | no | immediate | 420 of 547 | 293.9 | 97/120 | 230/248 | 56/61 | 4/10 | 33/108 | 5.8 s | 43 of 49 GB | 6 | $0.039 |
| 2 | no | queue | 488 of 547 | 341.5 | 96/120 | 230/248 | 56/61 | 5/10 | 101/108 | 5.8 s | 43 of 49 GB | 7 | $0.035 |
| 4 | no | immediate | 798 of 1076 | 558.4 | 184/243 | 440/496 | 115/122 | 7/23 | 52/192 | 2.4 s | 43 of 49 GB | 7 | $0.046 |
| 4 | no | queue | 927 of 1076 | 648.7 | 182/243 | 436/496 | 115/122 | 14/23 | 180/192 | 6.4 s | 43 of 49 GB | 9 | $0.049 |
| 8 | no | immediate | 1396 of 2188 | 943 | 230/490 | 818/1008 | 226/245 | 11/49 | 111/396 | 2.7 s | 43 of 49 GB | 10 | $0.046 |
| 8 | no | queue | 1628 of 2188 | 1099.7 | 223/490 | 794/1008 | 226/245 | 8/49 | 377/396 | 15.3 s | 43 of 49 GB | 22 | $0.087 |
| 1 | yes | immediate | 195 of 267 | 136.5 | 36/58 | 113/124 | 29/31 | 2/6 | 15/48 | unknown | 33 of 41 GB | 13 | $0.045 |
| 1 | yes | queue | 228 of 267 | 159.5 | 34/58 | 116/124 | 29/31 | 3/6 | 46/48 | unknown | 33 of 41 GB | 16 | $0.039 |
| 2 | yes | immediate | 399 of 547 | 279.2 | 79/120 | 230/248 | 56/61 | 1/10 | 33/108 | unknown | 33 of 41 GB | 11 | $0.040 |
| 2 | yes | queue | 444 of 547 | 310.7 | 49/120 | 234/248 | 56/61 | 5/10 | 100/108 | unknown | 33 of 41 GB | 23 | $0.044 |
| 4 | yes | immediate | 749 of 1076 | 524.1 | 142/243 | 439/496 | 115/122 | 2/23 | 51/192 | 6.1 s | 33 of 41 GB | 13 | $0.044 |
| 4 | yes | queue | 747 of 1076 | 522.7 | 8/243 | 434/496 | 115/122 | 11/23 | 179/192 | unknown | 33 of 41 GB | 13 | $0.036 |
| 8 | yes | immediate | 1312 of 2188 | 886.3 | 156/490 | 818/1008 | 226/245 | 1/49 | 111/396 | 6.1 s | 33 of 41 GB | 16 | $0.045 |
| 8 | yes | queue | 1435 of 2188 | 969.4 | 13/490 | 808/1008 | 226/245 | 11/49 | 377/396 | unknown | 33 of 41 GB | 25 | $0.040 |

**small-24: simulated, not measured**

| Callers | Build | Admission | Accepted | Per hour | interactive | embedding | ranking | reasoning | indexing | Interactive first text, p95 | Peak memory | Unloads | Cost per accepted |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | no | immediate | 207 of 267 | 144.9 | 49/58 | 114/124 | 29/31 | 0/6 | 15/48 | unknown | 13 of 15 GB | 2 | $0.035 |
| 1 | no | queue | 241 of 267 | 168.6 | 49/58 | 117/124 | 29/31 | 0/6 | 46/48 | unknown | 13 of 15 GB | 2 | $0.031 |
| 2 | no | immediate | 419 of 547 | 293.2 | 99/120 | 231/248 | 56/61 | 0/10 | 33/108 | 2.1 s | 13 of 15 GB | 5 | $0.035 |
| 2 | no | queue | 486 of 547 | 340.1 | 98/120 | 231/248 | 56/61 | 0/10 | 101/108 | 5.8 s | 13 of 15 GB | 6 | $0.030 |
| 4 | no | immediate | 800 of 1076 | 559.8 | 191/243 | 442/496 | 115/122 | 0/23 | 52/192 | 2.1 s | 13 of 15 GB | 8 | $0.043 |
| 4 | no | queue | 930 of 1076 | 650.8 | 196/243 | 439/496 | 115/122 | 0/23 | 180/192 | 5.8 s | 13 of 15 GB | 11 | $0.035 |
| 8 | no | immediate | 1432 of 2188 | 967.3 | 256/490 | 835/1008 | 226/245 | 0/49 | 115/396 | 2.4 s | 13 of 15 GB | 11 | $0.043 |
| 8 | no | queue | 1715 of 2188 | 1158.5 | 283/490 | 829/1008 | 226/245 | 0/49 | 377/396 | 14.2 s | 13 of 15 GB | 10 | $0.056 |
| 1 | yes | immediate | 157 of 267 | 109.9 | 0/58 | 113/124 | 29/31 | 0/6 | 15/48 | unknown | 3 of 7 GB | 0 | $0.042 |
| 1 | yes | queue | 191 of 267 | 133.7 | 0/58 | 116/124 | 29/31 | 0/6 | 46/48 | unknown | 3 of 7 GB | 0 | $0.035 |
| 2 | yes | immediate | 319 of 547 | 223.2 | 0/120 | 230/248 | 56/61 | 0/10 | 33/108 | unknown | 3 of 7 GB | 0 | $0.037 |
| 2 | yes | queue | 387 of 547 | 270.8 | 0/120 | 230/248 | 56/61 | 0/10 | 101/108 | unknown | 3 of 7 GB | 0 | $0.029 |
| 4 | yes | immediate | 608 of 1076 | 425.5 | 0/243 | 442/496 | 115/122 | 0/23 | 51/192 | unknown | 3 of 7 GB | 0 | $0.040 |
| 4 | yes | queue | 736 of 1076 | 515 | 0/243 | 441/496 | 115/122 | 0/23 | 180/192 | unknown | 3 of 7 GB | 0 | $0.027 |
| 8 | yes | immediate | 1173 of 2188 | 792.4 | 0/490 | 835/1008 | 226/245 | 0/49 | 112/396 | unknown | 3 of 7 GB | 0 | $0.039 |
| 8 | yes | queue | 1459 of 2188 | 985.6 | 0/490 | 855/1008 | 226/245 | 0/49 | 378/396 | unknown | 3 of 7 GB | 0 | $0.027 |

**large-128: simulated, not measured**

| Callers | Build | Admission | Accepted | Per hour | interactive | embedding | ranking | reasoning | indexing | Interactive first text, p95 | Peak memory | Unloads | Cost per accepted |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | no | immediate | 209 of 267 | 146.3 | 48/58 | 114/124 | 29/31 | 3/6 | 15/48 | unknown | 43 of 103 GB | 3 | $0.039 |
| 1 | no | queue | 243 of 267 | 170 | 48/58 | 117/124 | 29/31 | 3/6 | 46/48 | unknown | 43 of 103 GB | 3 | $0.034 |
| 2 | no | immediate | 420 of 547 | 293.9 | 97/120 | 230/248 | 56/61 | 4/10 | 33/108 | 5.8 s | 43 of 103 GB | 6 | $0.039 |
| 2 | no | queue | 488 of 547 | 341.5 | 96/120 | 230/248 | 56/61 | 5/10 | 101/108 | 5.8 s | 43 of 103 GB | 7 | $0.035 |
| 4 | no | immediate | 798 of 1076 | 558.4 | 184/243 | 440/496 | 115/122 | 7/23 | 52/192 | 2.4 s | 43 of 103 GB | 7 | $0.046 |
| 4 | no | queue | 927 of 1076 | 648.7 | 182/243 | 436/496 | 115/122 | 14/23 | 180/192 | 6.4 s | 43 of 103 GB | 9 | $0.049 |
| 8 | no | immediate | 1396 of 2188 | 943 | 230/490 | 818/1008 | 226/245 | 11/49 | 111/396 | 2.7 s | 43 of 103 GB | 10 | $0.046 |
| 8 | no | queue | 1628 of 2188 | 1099.7 | 223/490 | 794/1008 | 226/245 | 8/49 | 377/396 | 15.3 s | 43 of 103 GB | 22 | $0.087 |
| 1 | yes | immediate | 208 of 267 | 145.6 | 48/58 | 113/124 | 29/31 | 3/6 | 15/48 | unknown | 43 of 96 GB | 3 | $0.043 |
| 1 | yes | queue | 241 of 267 | 168.6 | 47/58 | 116/124 | 29/31 | 3/6 | 46/48 | unknown | 43 of 96 GB | 4 | $0.040 |
| 2 | yes | immediate | 417 of 547 | 291.8 | 96/120 | 229/248 | 56/61 | 4/10 | 32/108 | 6.1 s | 43 of 96 GB | 6 | $0.043 |
| 2 | yes | queue | 489 of 547 | 342.2 | 94/120 | 234/248 | 56/61 | 5/10 | 100/108 | 6.1 s | 43 of 96 GB | 7 | $0.039 |
| 4 | yes | immediate | 780 of 1076 | 545.8 | 171/243 | 438/496 | 115/122 | 6/23 | 50/192 | 3.0 s | 43 of 96 GB | 7 | $0.051 |
| 4 | yes | queue | 898 of 1076 | 628.4 | 166/243 | 428/496 | 115/122 | 10/23 | 179/192 | 7.6 s | 43 of 96 GB | 13 | $0.061 |
| 8 | yes | immediate | 1331 of 2188 | 899.1 | 190/490 | 798/1008 | 225/245 | 9/49 | 109/396 | 3.0 s | 43 of 96 GB | 8 | $0.053 |
| 8 | yes | queue | 1489 of 2188 | 1005.8 | 158/490 | 725/1008 | 225/245 | 4/49 | 377/396 | 15.1 s | 43 of 96 GB | 21 | $0.110 |
