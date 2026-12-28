# Following a value (#216)

`rowTies` says whether a value that chooses a row is one that a check compared. For that it has to know where the value comes from.
[`values.ts`](../../src/workflows/map/values.ts) reads one function, [`statements.ts`](../../src/workflows/map/statements.ts) puts each value beside its mark in the SQL text, and
[`origin.ts`](../../src/workflows/map/origin.ts) joins functions: argument to parameter, call to return. What is not followed stays unknown, with its reason and the exact expression.

## Before and after

StudioOS at `2a85ae8db3306a75749bc232564cf662d1b6e39a`, the same graph (`sha256:cab5bd1c…`), all 2,804 changing endpoints. "Before" is `cf893eb`, and was reproduced byte for byte before the work started.

| | `held` | `no-value` | `role-only` | `other-value` | `no-check` | `unsettled` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Updates and deletes before | 1,962 | 405 | 837 | 472 | 617 | 3,016 |
| Updates and deletes after | 3,470 | 501 | 1,082 | 151 | 458 | 1,647 |
| New rows before | 3,148 | 0 | 630 | 286 | 359 | 7,274 |
| New rows after | 4,940 | 0 | 1,052 | 172 | 677 | 4,856 |

**Unsettled updates and deletes went from 3,016 to 1,647, which is 45% fewer.** The target of #216 was 15%. No reason was dropped to get there: a value leaves `unsettled` only when its source was found.
Adding `other-value` and `no-check` with incomplete evidence, which are open questions too, it went from 4,103 to 2,253, or 45% fewer. That is the number to compare, because a value can move from one kind of open to the other.

- **None of these numbers is a finding about the product.** 574 of the 577 changes of owned rows under `other-value` or `no-check` have incomplete evidence. The other 3 belong to two endpoints that are open by design.
- **129 changes that were `held` are not any more.** One cause: the old rules took any `user.id` for the caller. An administrator's helper uses the same words for another person, so the name proves nothing now, and only the value counts.
- **Full and incremental graphs** have the same digest, and one part of sixteen of the sweep gives the same bytes on both.
- **It costs time.** For the 120 sampled endpoints of [CHAINS.md](CHAINS.md), four parts side by side, p95 went from 2.6 s to between 2.8 and 3.1 s in four runs. The middle stayed under 0.5 s.

## Checked by others

Two rounds, each with 30 places that were `unsettled` before, picked by a fixed seed in groups of one verdict. Reviewers were fresh model sessions of the same account. They got the definitions, the source and the place, and not the verdict.
**This is a second reading, not independent human approval.**

| Verdict of the tool | Round 1, before the corrections | Round 2, other places |
| --- | --- | --- |
| `held` | 11 of 12 confirmed, 1 on a way that never runs | 11 of 12 confirmed, 1 wrong |
| `role-only` | 3 of 5, 1 is held, 1 not decided | 4 of 4 |
| `other-value`, `no-check` | 1 of 10, 7 are held, 1 is `role-only`, 1 not decided | 3 of 14, 7 are held, 3 are `role-only`, 1 not decided |
| `no-value` | 0 of 3: all on a way that never runs | none picked |

What the rounds changed:

- **A row that was read by an unknown value counted as a known, unchecked one.** The first count was 794 `unsettled` for that reason. Now the doubt goes on to every field of such a row.
- **A refusal of those who have a row counted like a refusal of those who have none.** "This code was used already" then made the code a checked one. The one wrong `held` of round 2 came from it, and it was in the rules before this work. The direction of the refusal counts now.
- **A key that is fixed to `null` or 0** is told with a doubt, because that way may never run.
- `analyses` is the plural of `analysis`.

**So read `other-value` and `no-check` with incomplete evidence as open questions.** Most of them are held by a check that this tool did not recognize. The rounds were not repeated after the last corrections.

## Reasons

| Kind | Meaning | Updates and deletes now |
| --- | --- | ---: |
| `call` | The function that gives the value is not in the repository, not resolved or not read | 472 |
| `caller` | A parameter that the caller does not give, or whose caller is not known | 258 |
| `framework` | A value that the framework sets | 5 |
| `object` | A field that the object does not show, or one with a worked-out name | 163 |
| `branch` | It is a checked value on some ways only, or in one of several tables | 204 |
| `statement` | The values are not beside the statement, or its text is built at run time | 75 |
| `syntax` | An expression that is not read | 0 |
| `name` | A name with no value in this file | 26 |
| `identity` | It is known where the value comes from, and not that it is the same thing as the column | 394 |
| `limit` | A bound on depth, ways or size, or a value made from itself | 156 |
| `source` | The statement or a file is not there | 0 |

One change can have several. Before this work the reasons had no kinds, and the most frequent texts were a call that was not followed, a value that is worked out, values that are not written beside the statement, and objects put together from others.
`swept` prints the same table by [part of the platform](README.md#every-changing-endpoint-of-studioos).

## What is followed

| Construct | What is known afterwards |
| --- | --- |
| Names | Each block has its own. An inner name hides the outer one, and a closure reads the name of the function around it |
| `const { a: { b }, ...rest } = x`, defaults, `[a, b] = [x, y]` | Each name gets its own field. A default is another way |
| `{ ...x, id }`, `Object.assign`, `row.id = x` | The later one wins. If the write is conditional, both stay |
| Arguments, returns and `await` | A parameter gets what this caller gives. All returns count, apart from an answer such as `c.json(…)` |
| Handlers that a wrapper runs, `c.set` and `c.get` | The wrapper's argument, or what middleware of this route has set |
| Lists | `map`, `filter`, `find`, `for…of`, `push`, spread, `Promise.all`, `new Set`, `new Map` with one kind of value |
| Statements | `cond ? A : B` with the values of the same branch, kept statements, `DB.batch`, lists that grow, `IN (?, ?, …)`, `json_each(?)`, a local function that prepares |
| Worked-out values | A template or a hash keeps its parts. It is as good as its weakest part, and one checked part never makes the whole checked |

## What is not

| Construct | What happens |
| --- | --- |
| A function handed over as an argument, unless it is written there | `call` |
| Packages outside the repository | `call` |
| A `Map` filled under one key and read under another | `call` or `object` |
| A field whose name is worked out, getters, classes, `this` | `object` or `syntax` |
| Which way of a branch runs | Every way counts. If they disagree, the weakest is reported, and the evidence is `incomplete` |
| The order of two writes to one name in different branches | Both stay |
| A row that was read by a value which is not followed | None of its fields is taken as unchecked |
| A helper that says whether a row exists | It counts as a right only if it ends there. How the caller uses the answer is not compared |
| A check of one element of a list | It says nothing about the others: `branch` |
| Recursion, more than 16 steps, more than 12 ways | `limit` |
| SQL whose text is only known at run time | `statement` |

## What never counts as a check

A name such as `user` or `projectId`; a check of a role, for a row of somebody; a check in the browser; a check after the write; a check that only some requests meet; a value that was mixed with the checked one.
The [tests](../../src/workflows/map/test/values.test.ts) pair constructs with a near miss of this list that must not be `held`.

## Limits of the method

- `held` is about which row, not about what the caller may do with it.
- A refusal that this tool did not recognize leaves the evidence `incomplete`. It is never read as absent.
- It is a reading of source text. It certifies nothing about security.
- The sweeps name endpoints, so they stay out of Git. A concrete doubt about one goes to its owner in private.
