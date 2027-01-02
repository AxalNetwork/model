# Mixed work on one computer: refuse at once, wait, or keep a reserve? (#144, #226)

**Every number here is simulated.** No model ran. The gateway, its memory governor, the account of the host and the
ledger are the real ones. The speed, size and success of the models are assumptions, written at the top of
`bench/models/mixed.ts` before the first run. So the tables compare three ways to admit work under these assumptions.
They say nothing about the speed of a Mac.

## Result

- **Keep the immediate refusal that is in force.** Nothing in `src/` uses either queue.
- **Reject the plain queue.** With a build and 4 callers it loses nearly all interactive work: 142 → 8, 106 → 12, 91 → 8.
- **Keep the queue with a reserve as an experiment**, and measure real durations before anybody thinks of using it. In all
  32 cases on `m5-pro-64` it accepted at least as much interactive work as immediate refusal, and more index work.
  On `large-128` it lost one answer in one case (8 callers, build: 190 → 189).
- **It has a price: long reasoning.** With a build and 4 callers it finished 2, 3, 3 and 2 long tasks. Immediate refusal
  finished 2, 5, 5 and 5, and the plain queue 11, 13, 13 and 5. Long reasoning needs another time or another machine.

The target of #226 was 95 % of the interactive work that immediate refusal accepts, with 4 callers and a build:

| Trace | Immediate | Queue | Reserve | Reserve against immediate | Background work in time, reserve |
| --- | --- | --- | --- | --- | --- |
| s1 | 142 | 8 | 158 | 111 % | yes: 2 reasoning, 180 index |
| s2 | 106 | 12 | 148 | 140 % | yes: 3 reasoning, 154 index |
| s3 | 91 | 8 | 130 | 143 % | yes: 3 reasoning, 173 index |
| stress-226 | 82 | 22 | 186 | 227 % | yes: 2 reasoning, 415 index |

The limits of the reserve were set before the first run and not changed afterwards. The code was corrected twice after
the first results of seed s1: work that found a busy model used up a background place, and one caller could take every place.
Seeds s2, s3 and the full stress trace ran only after that.

## Why the queue lost the interactive work

With a build, 41 GB are left for models. The small model, the large one and the two servers need 43 GB, so only one of the
two models can be loaded. Trace s1, 4 callers:

| | Interactive accepted | Long tasks started | Minutes with long work | Minutes between two of them |
| --- | --- | --- | --- | --- |
| Immediate | 142 | 4 | 13.4 | 41.7 |
| Queue | 8 | 20 | 64.0 | 2.1 |
| Queue without its rule for old work | 11 | 19 | 64.9 | 3.2 |
| Reserve | 158 | 3 | 11.0 | 38.0 |

The rule "after 60 s, nothing else starts before the oldest work" looked like the cause. It is not: without it, 11 instead
of 8 answers are accepted. The cause is that **waiting makes long work run without a gap**. Immediate refusal turns most of
it away, and that leaves the machine to the questions. A question lives for 30 s and a long task runs for minutes, so 214 of
243 questions ended as `TOO_LATE`.

## What is compared

| | Immediate, in force today | Queue, experiment | Reserve, experiment |
| --- | --- | --- | --- |
| No room | Refused, the caller may try again | Waits, at most 64 pieces and 24 for each task | The same, and background work may fill only half of the places |
| Order | First come | The task that got the least time, then the earliest deadline | Answers first, then the same. Running work counts too |
| Too late | Not checked | Refused as soon as the work cannot end in time | The same, by how long earlier work of its kind took |
| Background work | No limit | No limit | Two at once |
| Work that pushes the interactive model out | Can be kept out forever | After 60 s, nothing else that needs memory starts first | One at a time, after 60 s, when no answer is running. Then a rest, so that it gets at most 15 % of the time. After 240 s no new answer starts before it |
| Permission, rights, price, budget, memory | Checked by the gateway at the start | The same, after the wait | The same, after the wait |
| Model | The pinned one | If its settings changed during the wait, the work is refused | The same |

A running call is never stopped. Both queues are in `bench/models/mixed-queue.ts`.

Work: questions, bursts of embeddings, ranking, long reasoning and index work for each caller. Somebody waits for the first
three. A build takes 8 GB and makes each call slower. Models may use 80 % of the memory, less the system and the build. The
embedding and ranking servers run all the time and are counted once. The stress trace (`--shape stress --seed stress-226`)
lets every caller ask at the same moment twice a minute, and long work never runs out.

Each report accounts for every piece of work. In all runs no reservation stayed open, none was settled twice, no memory
stayed charged for a model that was gone, no call was lost because its model was unloaded, and no queue was longer than its
limit. `bench/models/test/mixed.test.ts` covers an unload that hangs, unreadable memory, a machine that swaps, a failing
runtime, a permission or setting that changes during the wait, late refusal of evidence, cancelled work at the head of the
queue, work that arrives together, and background work without a pause.

## All cases on `m5-pro-64`, one simulated hour each

Each cell is immediate / queue / reserve. "Missed" counts questions without a result in time, for whatever reason. "Worst
caller" is the accepted share of the caller who got the least.

| Trace | Callers | Build | Interactive accepted | Reserve against immediate | Interactive missed | Worst caller, % | Reasoning | Index | All accepted |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| s1 | 1 | no | 48 / 48 / 48 | 100 % | 3 / 3 / 3 | 83 / 83 / 83 | 3 / 3 / 3 | 15 / 46 / 46 | 209 / 243 / 243 |
| s1 | 2 | no | 97 / 96 / 98 | 101 % | 7 / 8 / 6 | 79 / 79 / 81 | 4 / 5 / 5 | 33 / 101 / 101 | 420 / 488 / 494 |
| s1 | 4 | no | 184 / 182 / 193 | 105 % | 35 / 36 / 23 | 72 / 71 / 78 | 7 / 14 / 11 | 52 / 180 / 179 | 798 / 927 / 964 |
| s1 | 8 | no | 230 / 223 / 253 | 110 % | 207 / 220 / 181 | 38 / 33 / 45 | 11 / 8 / 12 | 111 / 377 / 312 | 1396 / 1628 / 1749 |
| s1 | 1 | yes | 36 / 34 / 41 | 114 % | 17 / 19 / 13 | 62 / 59 / 71 | 2 / 3 / 2 | 15 / 46 / 46 | 195 / 228 / 234 |
| s1 | 2 | yes | 79 / 49 / 84 | 106 % | 27 / 64 / 25 | 63 / 40 / 69 | 1 / 5 / 2 | 33 / 100 / 101 | 399 / 444 / 477 |
| s1 | 4 | yes | 142 / 8 / 158 | 111 % | 85 / 235 / 65 | 55 / 2 / 60 | 2 / 11 / 2 | 51 / 179 / 180 | 749 / 747 / 921 |
| s1 | 8 | yes | 156 / 13 / 190 | 122 % | 295 / 476 / 261 | 18 / 0 / 24 | 1 / 11 / 2 | 111 / 377 / 349 | 1312 / 1435 / 1713 |
| s2 | 1 | no | 52 / 52 / 52 | 100 % | 1 / 1 / 1 | 84 / 84 / 84 | 5 / 5 / 5 | 9 / 33 / 33 | 204 / 228 / 228 |
| s2 | 2 | no | 93 / 93 / 93 | 100 % | 5 / 5 / 5 | 68 / 68 / 68 | 7 / 8 / 8 | 22 / 77 / 77 | 398 / 454 / 454 |
| s2 | 4 | no | 160 / 174 / 179 | 112 % | 45 / 27 / 23 | 53 / 63 / 62 | 8 / 13 / 15 | 46 / 154 / 154 | 749 / 861 / 886 |
| s2 | 8 | no | 228 / 222 / 248 | 109 % | 185 / 190 / 167 | 42 / 37 / 43 | 8 / 13 / 9 | 94 / 343 / 298 | 1341 / 1563 / 1662 |
| s2 | 1 | yes | 39 / 37 / 45 | 115 % | 15 / 17 / 10 | 63 / 60 / 73 | 5 / 5 / 3 | 9 / 33 / 33 | 189 / 212 / 218 |
| s2 | 2 | yes | 69 / 42 / 81 | 117 % | 38 / 72 / 22 | 52 / 30 / 58 | 5 / 8 / 3 | 22 / 77 / 77 | 370 / 402 / 436 |
| s2 | 4 | yes | 106 / 12 / 148 | 140 % | 112 / 227 / 57 | 40 / 2 / 50 | 5 / 13 / 3 | 47 / 154 / 154 | 686 / 698 / 843 |
| s2 | 8 | yes | 182 / 12 / 186 | 102 % | 245 / 457 / 235 | 32 / 0 / 29 | 3 / 9 / 2 | 93 / 343 / 332 | 1286 / 1333 / 1627 |
| s3 | 1 | no | 48 / 48 / 48 | 100 % | 1 / 1 / 1 | 80 / 80 / 80 | 5 / 5 / 5 | 14 / 44 / 44 | 205 / 235 / 235 |
| s3 | 2 | no | 88 / 88 / 88 | 100 % | 3 / 3 / 3 | 65 / 65 / 65 | 8 / 10 / 10 | 30 / 92 / 92 | 393 / 458 / 465 |
| s3 | 4 | no | 141 / 149 / 159 | 113 % | 41 / 28 / 17 | 49 / 53 / 59 | 13 / 14 / 18 | 56 / 173 / 173 | 739 / 874 / 899 |
| s3 | 8 | no | 230 / 222 / 249 | 108 % | 181 / 196 / 157 | 37 / 36 / 37 | 12 / 12 / 11 | 109 / 369 / 320 | 1354 / 1580 / 1697 |
| s3 | 1 | yes | 31 / 30 / 40 | 129 % | 20 / 21 / 9 | 52 / 50 / 67 | 5 / 5 / 3 | 14 / 44 / 44 | 188 / 217 / 225 |
| s3 | 2 | yes | 53 / 36 / 76 | 143 % | 51 / 74 / 21 | 35 / 27 / 56 | 6 / 10 / 4 | 30 / 92 / 92 | 353 / 406 / 447 |
| s3 | 4 | yes | 91 / 8 / 130 | 143 % | 113 / 229 / 60 | 31 / 2 / 46 | 5 / 13 / 3 | 55 / 173 / 173 | 676 / 728 / 855 |
| s3 | 8 | yes | 154 / 14 / 191 | 124 % | 273 / 455 / 231 | 24 / 2 / 31 | 3 / 5 / 2 | 108 / 369 / 339 | 1266 / 1398 / 1649 |
| stress-226 | 1 | no | 90 / 87 / 90 | 100 % | 5 / 9 / 5 | 75 / 73 / 75 | 10 / 11 / 11 | 22 / 130 / 140 | 255 / 362 / 375 |
| stress-226 | 2 | no | 188 / 173 / 189 | 101 % | 11 / 32 / 11 | 74 / 69 / 75 | 11 / 10 / 13 | 49 / 259 / 238 | 509 / 704 / 707 |
| stress-226 | 4 | no | 182 / 207 / 242 | 133 % | 258 / 229 / 194 | 0 / 36 / 42 | 12 / 7 / 11 | 95 / 486 / 346 | 807 / 1167 / 1152 |
| stress-226 | 8 | no | 175 / 137 / 224 | 128 % | 747 / 798 / 685 | 0 / 11 / 10 | 11 / 8 / 14 | 177 / 742 / 353 | 1362 / 1727 / 1731 |
| stress-226 | 1 | yes | 45 / 19 / 77 | 171 % | 61 / 96 / 24 | 38 / 16 / 64 | 7 / 11 / 3 | 22 / 128 / 127 | 207 / 290 / 341 |
| stress-226 | 2 | yes | 100 / 11 / 163 | 163 % | 119 / 226 / 45 | 39 / 3 / 64 | 5 / 6 / 1 | 49 / 251 / 247 | 415 / 513 / 678 |
| stress-226 | 4 | yes | 82 / 22 / 186 | 227 % | 382 / 453 / 253 | 0 / 3 / 23 | 5 / 5 / 2 | 95 / 483 / 415 | 700 / 1003 / 1156 |
| stress-226 | 8 | yes | 37 / 19 / 192 | 519 % | 917 / 938 / 726 | 0 / 0 / 9 | 12 / 3 / 3 | 174 / 755 / 382 | 1212 / 1615 / 1717 |

A percentile is `unknown` when fewer than five observations lie beyond it. Compare the times with care: the reserve answers
questions that the others refuse, and those waited longest. First visible text counts from the arrival.

| Trace | Callers | Build | First visible text, p50 in s | p95 in s | Unloads | Cost per accepted task, $ | Peak memory, GB |
| --- | --- | --- | --- | --- | --- | --- | --- |
| s1 | 1 | no | 0.8 / 0.8 / 0.8 | unknown / unknown / unknown | 3 / 3 / 3 | 0.039 / 0.034 / 0.034 | 43 / 43 / 43 |
| s1 | 2 | no | 0.8 / 1.1 / 1.1 | 5.8 / 5.8 / 5.8 | 6 / 7 / 6 | 0.039 / 0.035 / 0.029 | 43 / 43 / 43 |
| s1 | 4 | no | 1.1 / 1.4 / 1.4 | 2.4 / 8.6 / 7.1 | 7 / 9 / 8 | 0.046 / 0.049 / 0.035 | 43 / 43 / 43 |
| s1 | 8 | no | 1.4 / 6.3 / 4.9 | 2.7 / 22.6 / 15.4 | 10 / 22 / 9 | 0.046 / 0.087 / 0.050 | 43 / 43 / 43 |
| s1 | 1 | yes | 1.1 / 1.1 / 1.1 | unknown / unknown / unknown | 13 / 16 / 9 | 0.045 / 0.039 / 0.038 | 33 / 33 / 33 |
| s1 | 2 | yes | 1.1 / 1.1 / 1.1 | unknown / unknown / 6.1 | 11 / 23 / 12 | 0.040 / 0.044 / 0.030 | 33 / 33 / 33 |
| s1 | 4 | yes | 1.4 / 10.5 / 1.4 | 6.1 / unknown / 8.9 | 13 / 13 / 12 | 0.044 / 0.036 / 0.034 | 33 / 33 / 33 |
| s1 | 8 | yes | 1.4 / 12.4 / 4.7 | 6.1 / unknown / 15.4 | 16 / 25 / 14 | 0.045 / 0.040 / 0.051 | 33 / 33 / 33 |
| s2 | 1 | no | 0.8 / 0.8 / 0.8 | unknown / unknown / unknown | 1 / 1 / 1 | 0.043 / 0.039 / 0.033 | 43 / 43 / 43 |
| s2 | 2 | no | 0.8 / 1.1 / 1.1 | 1.4 / 2.4 / 1.4 | 4 / 4 / 4 | 0.047 / 0.038 / 0.036 | 43 / 43 / 43 |
| s2 | 4 | no | 1.1 / 1.4 / 1.4 | 5.8 / 11.6 / 9.3 | 12 / 14 / 12 | 0.048 / 0.048 / 0.042 | 43 / 43 / 43 |
| s2 | 8 | no | 1.4 / 6.4 / 4.3 | 2.7 / 22.2 / 15.2 | 7 / 14 / 10 | 0.050 / 0.079 / 0.052 | 43 / 43 / 43 |
| s2 | 1 | yes | 1.1 / 1.1 / 1.1 | unknown / unknown / unknown | 10 / 13 / 7 | 0.047 / 0.045 / 0.034 | 33 / 33 / 33 |
| s2 | 2 | yes | 1.1 / 1.4 / 1.1 | unknown / unknown / 6.1 | 14 / 23 / 10 | 0.047 / 0.051 / 0.039 | 33 / 33 / 33 |
| s2 | 4 | yes | 1.4 / 10.6 / 1.4 | 6.4 / unknown / 8.1 | 16 / 23 / 13 | 0.048 / 0.044 / 0.038 | 33 / 33 / 33 |
| s2 | 8 | yes | 1.4 / 8.5 / 4.2 | 2.7 / unknown / 14.1 | 10 / 19 / 10 | 0.051 / 0.044 / 0.048 | 33 / 33 / 33 |
| s3 | 1 | no | 0.8 / 0.8 / 0.8 | unknown / unknown / unknown | 2 / 2 / 2 | 0.024 / 0.021 / 0.021 | 43 / 43 / 43 |
| s3 | 2 | no | 1.1 / 1.1 / 1.1 | 1.8 / 2.4 / 1.8 | 4 / 4 / 4 | 0.031 / 0.026 / 0.027 | 43 / 43 / 43 |
| s3 | 4 | no | 1.1 / 1.4 / 1.4 | 2.4 / 10.1 / 7.4 | 6 / 16 / 10 | 0.038 / 0.045 / 0.033 | 43 / 43 / 43 |
| s3 | 8 | no | 1.4 / 6.5 / 5.0 | 2.7 / 21.4 / 15.1 | 12 / 16 / 9 | 0.037 / 0.079 / 0.045 | 43 / 43 / 43 |
| s3 | 1 | yes | 1.1 / 1.1 / 1.1 | unknown / unknown / unknown | 15 / 18 / 7 | 0.026 / 0.032 / 0.019 | 33 / 33 / 33 |
| s3 | 2 | yes | 1.1 / 1.4 / 1.1 | unknown / unknown / 6.1 | 14 / 23 / 10 | 0.031 / 0.034 / 0.028 | 33 / 33 / 33 |
| s3 | 4 | yes | 1.4 / 7.9 / 1.4 | 6.4 / unknown / 8.6 | 16 / 14 / 14 | 0.041 / 0.032 / 0.033 | 33 / 33 / 33 |
| s3 | 8 | yes | 1.4 / 11.5 / 4.5 | 6.4 / unknown / 15.1 | 16 / 28 / 8 | 0.041 / 0.035 / 0.046 | 33 / 33 / 33 |
| stress-226 | 1 | no | 1.1 / 1.1 / 1.1 | 1.4 / 6.1 / 1.8 | 5 / 9 / 5 | 0.048 / 0.041 / 0.030 | 43 / 43 / 43 |
| stress-226 | 2 | no | 1.1 / 1.4 / 1.4 | 1.4 / 7.9 / 1.8 | 3 / 22 / 3 | 0.050 / 0.058 / 0.033 | 43 / 43 / 43 |
| stress-226 | 4 | no | 1.1 / 8.9 / 2.6 | 2.1 / 26.0 / 15.1 | 3 / 106 / 38 | 0.044 / 0.108 / 0.045 | 43 / 43 / 43 |
| stress-226 | 8 | no | 1.4 / 9.2 / 2.9 | 2.7 / 26.5 / 15.4 | 4 / 126 / 47 | 0.036 / 0.097 / 0.041 | 43 / 43 / 43 |
| stress-226 | 1 | yes | 1.1 / 6.1 / 1.1 | unknown / unknown / 6.1 | 24 / 33 / 14 | 0.059 / 0.051 / 0.036 | 33 / 33 / 33 |
| stress-226 | 2 | yes | 1.4 / 16.5 / 1.4 | 7.6 / unknown / 2.1 | 21 / 33 / 7 | 0.055 / 0.067 / 0.034 | 33 / 33 / 33 |
| stress-226 | 4 | yes | 1.4 / 13.6 / 2.6 | 7.6 / unknown / 15.4 | 23 / 42 / 39 | 0.042 / 0.042 / 0.042 | 33 / 33 / 33 |
| stress-226 | 8 | yes | 1.4 / 17.4 / 2.6 | unknown / unknown / 15.8 | 24 / 49 / 38 | 0.032 / 0.038 / 0.035 | 33 / 33 / 33 |

More accepted work is not always cheaper: with 8 callers the reserve costs up to 22 % more for each task than immediate
refusal.

## How much depends on the limits

4 callers with a build, interactive / reasoning / all accepted. `x` is one more usual trace (`--seed stress-x`).

| Changed limit | s1 | s2 | x |
| --- | --- | --- | --- |
| None: 15 %, 2 places, 240 s | 158 / 2 / 921 | 148 / 3 / 843 | 146 / 3 / 913 |
| 30 % of the time for long work | 137 / 3 / 900 | 116 / 3 / 811 | 120 / 6 / 891 |
| 50 % | 96 / 5 / 861 | 88 / 5 / 785 | 91 / 6 / 861 |
| 5 % | 180 / 1 / 942 | 168 / 1 / 861 | 159 / 2 / 925 |
| 1 place for background work | 160 / 2 / 918 | 149 / 3 / 844 | 153 / 3 / 920 |
| 4 places | 152 / 2 / 907 | 141 / 2 / 832 | 133 / 3 / 900 |
| Long work goes first after 120 s | 158 / 2 / 921 | 148 / 3 / 843 | 146 / 3 / 913 |
| after 600 s | 160 / 2 / 923 | 148 / 3 / 843 | 139 / 2 / 905 |

The share of time for long work decides nearly everything. It is a choice between questions and long tasks, not a value to
tune: at 50 %, interactive work falls below immediate refusal on s1 and s2.

## First token and first visible text (#131, #210)

These are two times. The runtime makes its first token, and the caller sees something only when the gateway releases it. An
answer that rests on evidence is released after the last check. Trace s1, 4 callers, build, all questions with evidence, and an
assumed 1 s to read the evidence:

| Admission | Gateway | First token of the runtime, p50 / p95 | First visible text, p50 / p95 | Text shown before the last check |
| --- | --- | --- | --- | --- |
| Immediate | before #210 | 3.1 s / 4.7 s | 3.1 s / 4.7 s | 158 answers |
| Immediate | with #210 | 3.1 s / 4.7 s | 15.6 s / 24.0 s | none |
| Reserve | before #210 | 3.4 s / 11.2 s | 3.4 s / 11.2 s | 164 answers |
| Reserve | with #210 | 3.4 s / 11.2 s | 17.2 s / 27.1 s | none |

The model writes at exactly the same moments in both versions, and the same work is accepted. Only the moment of release
moves. So **a benchmark that reports the time to the first token of the adapter no longer says what a person waits for** when
the answer rests on evidence. The simulated runtime
shows text while it writes. The MLX adapter on `main` hands over a plain answer only when it is complete; #249 changes that.
Without it, the same run (s1, plain answers, immediate refusal) would show its first text after 12.6 s instead of 1.4 s at p50.
An answer that was withheld or cancelled before anybody saw it has no first visible time. Text
that was shown before a call was cancelled is counted apart, as `provisional`.

## Run it again

It calls no model and needs no approval. The same seed gives the same report. One seed with all cases takes two to three
minutes.

```bash
node bench/models/mixed-run.ts --host m5-pro-64 --seed s1
node bench/models/mixed-run.ts --host m5-pro-64 --seed stress-226 --shape stress --callers 4 --build yes
node bench/models/mixed-run.ts --host m5-pro-64 --seed s1 --callers 4 --build yes --evidence 100 --check-ms 1000 --json
```

`--callers 1,2,4,8`, `--build yes`, `--minutes 60` and `--json` (with every single outcome and its times) are optional.

## What a real measurement needs

1. An authorized run of `bench/models/run.ts` on the machine, which gives real loading times, durations and memory.
2. These numbers in place of the assumptions, and the same comparison again. It is then a projection from measurements.
3. A replay with real models, with and without a build, and a review by somebody else, before any default changes.

## Other machines, seed s1

**small-24: simulated, not measured**

| Callers | Build | Admission | Accepted | Per hour | interactive | embedding | ranking | reasoning | indexing | Interactive first text, p95 | Peak memory | Unloads | Cost per accepted |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | no | immediate | 207 of 267 | 144.9 | 49/58 | 114/124 | 29/31 | 0/6 | 15/48 | unknown | 13 of 15 GB | 2 | $0.035 |
| 1 | no | queue | 241 of 267 | 168.6 | 49/58 | 117/124 | 29/31 | 0/6 | 46/48 | unknown | 13 of 15 GB | 2 | $0.031 |
| 1 | no | reserve | 241 of 267 | 168.6 | 49/58 | 117/124 | 29/31 | 0/6 | 46/48 | unknown | 13 of 15 GB | 2 | $0.031 |
| 2 | no | immediate | 419 of 547 | 293.2 | 99/120 | 231/248 | 56/61 | 0/10 | 33/108 | 2.1 s | 13 of 15 GB | 5 | $0.035 |
| 2 | no | queue | 486 of 547 | 340.1 | 98/120 | 231/248 | 56/61 | 0/10 | 101/108 | 5.8 s | 13 of 15 GB | 6 | $0.030 |
| 2 | no | reserve | 491 of 547 | 343.6 | 99/120 | 235/248 | 56/61 | 0/10 | 101/108 | 2.1 s | 13 of 15 GB | 5 | $0.027 |
| 4 | no | immediate | 800 of 1076 | 559.8 | 191/243 | 442/496 | 115/122 | 0/23 | 52/192 | 2.1 s | 13 of 15 GB | 8 | $0.043 |
| 4 | no | queue | 930 of 1076 | 650.8 | 196/243 | 439/496 | 115/122 | 0/23 | 180/192 | 5.8 s | 13 of 15 GB | 11 | $0.035 |
| 4 | no | reserve | 958 of 1076 | 670.4 | 197/243 | 466/496 | 115/122 | 0/23 | 180/192 | 5.8 s | 13 of 15 GB | 11 | $0.031 |
| 8 | no | immediate | 1432 of 2188 | 967.3 | 256/490 | 835/1008 | 226/245 | 0/49 | 115/396 | 2.4 s | 13 of 15 GB | 11 | $0.043 |
| 8 | no | queue | 1715 of 2188 | 1158.5 | 283/490 | 829/1008 | 226/245 | 0/49 | 377/396 | 14.2 s | 13 of 15 GB | 10 | $0.056 |
| 8 | no | reserve | 1842 of 2188 | 1244.3 | 301/490 | 947/1008 | 226/245 | 0/49 | 368/396 | 11.9 s | 13 of 15 GB | 8 | $0.036 |
| 1 | yes | immediate | 157 of 267 | 109.9 | 0/58 | 113/124 | 29/31 | 0/6 | 15/48 | unknown | 3 of 7 GB | 0 | $0.042 |
| 1 | yes | queue | 191 of 267 | 133.7 | 0/58 | 116/124 | 29/31 | 0/6 | 46/48 | unknown | 3 of 7 GB | 0 | $0.035 |
| 1 | yes | reserve | 191 of 267 | 133.7 | 0/58 | 116/124 | 29/31 | 0/6 | 46/48 | unknown | 3 of 7 GB | 0 | $0.035 |
| 2 | yes | immediate | 319 of 547 | 223.2 | 0/120 | 230/248 | 56/61 | 0/10 | 33/108 | unknown | 3 of 7 GB | 0 | $0.037 |
| 2 | yes | queue | 387 of 547 | 270.8 | 0/120 | 230/248 | 56/61 | 0/10 | 101/108 | unknown | 3 of 7 GB | 0 | $0.029 |
| 2 | yes | reserve | 391 of 547 | 273.6 | 0/120 | 234/248 | 56/61 | 0/10 | 101/108 | unknown | 3 of 7 GB | 0 | $0.024 |
| 4 | yes | immediate | 608 of 1076 | 425.5 | 0/243 | 442/496 | 115/122 | 0/23 | 51/192 | unknown | 3 of 7 GB | 0 | $0.040 |
| 4 | yes | queue | 736 of 1076 | 515 | 0/243 | 441/496 | 115/122 | 0/23 | 180/192 | unknown | 3 of 7 GB | 0 | $0.027 |
| 4 | yes | reserve | 761 of 1076 | 532.5 | 0/243 | 466/496 | 115/122 | 0/23 | 180/192 | unknown | 3 of 7 GB | 0 | $0.024 |
| 8 | yes | immediate | 1173 of 2188 | 792.4 | 0/490 | 835/1008 | 226/245 | 0/49 | 112/396 | unknown | 3 of 7 GB | 0 | $0.039 |
| 8 | yes | queue | 1459 of 2188 | 985.6 | 0/490 | 855/1008 | 226/245 | 0/49 | 378/396 | unknown | 3 of 7 GB | 0 | $0.027 |
| 8 | yes | reserve | 1546 of 2188 | 1044.3 | 0/490 | 948/1008 | 226/245 | 0/49 | 372/396 | unknown | 3 of 7 GB | 0 | $0.023 |

**large-128: simulated, not measured**

| Callers | Build | Admission | Accepted | Per hour | interactive | embedding | ranking | reasoning | indexing | Interactive first text, p95 | Peak memory | Unloads | Cost per accepted |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | no | immediate | 209 of 267 | 146.3 | 48/58 | 114/124 | 29/31 | 3/6 | 15/48 | unknown | 43 of 103 GB | 3 | $0.039 |
| 1 | no | queue | 243 of 267 | 170 | 48/58 | 117/124 | 29/31 | 3/6 | 46/48 | unknown | 43 of 103 GB | 3 | $0.034 |
| 1 | no | reserve | 243 of 267 | 170 | 48/58 | 117/124 | 29/31 | 3/6 | 46/48 | unknown | 43 of 103 GB | 3 | $0.034 |
| 2 | no | immediate | 420 of 547 | 293.9 | 97/120 | 230/248 | 56/61 | 4/10 | 33/108 | 5.8 s | 43 of 103 GB | 6 | $0.039 |
| 2 | no | queue | 488 of 547 | 341.5 | 96/120 | 230/248 | 56/61 | 5/10 | 101/108 | 5.8 s | 43 of 103 GB | 7 | $0.035 |
| 2 | no | reserve | 494 of 547 | 345.7 | 98/120 | 234/248 | 56/61 | 5/10 | 101/108 | 5.8 s | 43 of 103 GB | 6 | $0.029 |
| 4 | no | immediate | 798 of 1076 | 558.4 | 184/243 | 440/496 | 115/122 | 7/23 | 52/192 | 2.4 s | 43 of 103 GB | 7 | $0.046 |
| 4 | no | queue | 927 of 1076 | 648.7 | 182/243 | 436/496 | 115/122 | 14/23 | 180/192 | 6.4 s | 43 of 103 GB | 9 | $0.049 |
| 4 | no | reserve | 964 of 1076 | 674.6 | 193/243 | 466/496 | 115/122 | 11/23 | 179/192 | 6.8 s | 43 of 103 GB | 8 | $0.035 |
| 8 | no | immediate | 1396 of 2188 | 943 | 230/490 | 818/1008 | 226/245 | 11/49 | 111/396 | 2.7 s | 43 of 103 GB | 10 | $0.046 |
| 8 | no | queue | 1628 of 2188 | 1099.7 | 223/490 | 794/1008 | 226/245 | 8/49 | 377/396 | 15.3 s | 43 of 103 GB | 22 | $0.087 |
| 8 | no | reserve | 1749 of 2188 | 1181.5 | 253/490 | 947/1008 | 225/245 | 12/49 | 312/396 | 13.7 s | 43 of 103 GB | 9 | $0.050 |
| 1 | yes | immediate | 208 of 267 | 145.6 | 48/58 | 113/124 | 29/31 | 3/6 | 15/48 | unknown | 43 of 96 GB | 3 | $0.043 |
| 1 | yes | queue | 241 of 267 | 168.6 | 47/58 | 116/124 | 29/31 | 3/6 | 46/48 | unknown | 43 of 96 GB | 4 | $0.040 |
| 1 | yes | reserve | 242 of 267 | 169.3 | 48/58 | 116/124 | 29/31 | 3/6 | 46/48 | unknown | 43 of 96 GB | 3 | $0.037 |
| 2 | yes | immediate | 417 of 547 | 291.8 | 96/120 | 229/248 | 56/61 | 4/10 | 32/108 | 6.1 s | 43 of 96 GB | 6 | $0.043 |
| 2 | yes | queue | 489 of 547 | 342.2 | 94/120 | 234/248 | 56/61 | 5/10 | 100/108 | 6.1 s | 43 of 96 GB | 7 | $0.039 |
| 2 | yes | reserve | 491 of 547 | 343.6 | 96/120 | 234/248 | 56/61 | 5/10 | 100/108 | 6.1 s | 43 of 96 GB | 6 | $0.030 |
| 4 | yes | immediate | 780 of 1076 | 545.8 | 171/243 | 438/496 | 115/122 | 6/23 | 50/192 | 3.0 s | 43 of 96 GB | 7 | $0.051 |
| 4 | yes | queue | 898 of 1076 | 628.4 | 166/243 | 428/496 | 115/122 | 10/23 | 179/192 | 7.6 s | 43 of 96 GB | 13 | $0.061 |
| 4 | yes | reserve | 950 of 1076 | 664.8 | 183/243 | 465/496 | 115/122 | 11/23 | 176/192 | 7.1 s | 43 of 96 GB | 11 | $0.043 |
| 8 | yes | immediate | 1331 of 2188 | 899.1 | 190/490 | 798/1008 | 225/245 | 9/49 | 109/396 | 3.0 s | 43 of 96 GB | 8 | $0.053 |
| 8 | yes | queue | 1489 of 2188 | 1005.8 | 158/490 | 725/1008 | 225/245 | 4/49 | 377/396 | 15.1 s | 43 of 96 GB | 21 | $0.110 |
| 8 | yes | reserve | 1662 of 2188 | 1122.7 | 189/490 | 947/1008 | 225/245 | 11/49 | 290/396 | 13.9 s | 43 of 96 GB | 9 | $0.063 |

## Paired research and capacity experiment

Use the frozen `stress-226` seed with four callers and a build. Add `--research` for long-context background questions and `--evidence 50` for simulated evidence reads. `--index-batch 1` makes every index job cover eight documents processed singly inside the scripted backend. Use `--index-batch 8` to group those same documents in one wave. Each avoided wave saves 120 simulated milliseconds. Change one option at a time to compare the same `traceDigest`.

```bash
node bench/models/mixed-run.ts --host m5-pro-64 --seed stress-226 --minutes 60 --callers 4 --build yes --shape stress --research --evidence 50 --index-batch 1 --json
```

Run the same command with `--index-batch 8`, `--residency pinned-coder`, or `--context 4096` independently. Pinning the coder keeps its memory charged throughout the trace. The smaller context exercises admission of the research prompts. Repeat with `--host small-32` or `--host large-128` to vary the projected model budget. Use `--seed s1 --minutes 60 --callers 1,2,4,8` with no other workload options to reproduce the original trace and both build states.

Each arrival ends in a result, refusal, cancellation or failure. Useful throughput divides correct, on-time outcomes by the larger of the trace window and the time of the last outcome. Unused timeout callbacks do not extend that interval. Deadline misses include work declined because its remaining deadline was too short. The table uses first visible text rather than the adapter timestamp. The JSON reports both with sample counts, and also gives end-to-end p50 and p95, charged peak memory, cancellation delay and cost across all attempts. Host energy is unavailable. The estimated energy field uses simulated per-call time and rated power.

The original four-caller build result is reproducible with seed `s1`. Immediate admission delivered 142 on-time interactive answers, the plain queue delivered eight, and the reserve delivered 158. The reserve remains an experiment pending independent timing and quality evidence. The batch timings, context slack, hardware prices and power are fixture inputs.
