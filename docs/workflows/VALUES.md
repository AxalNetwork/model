# Following a value (#216)

`rowTies` says whether a value that chooses a row is one that a check compared. For that it has to know where the value comes from.
[`values.ts`](../../src/workflows/map/values.ts) reads one function, [`statements.ts`](../../src/workflows/map/statements.ts) puts each value beside its mark in the SQL text, and
[`origin.ts`](../../src/workflows/map/origin.ts) joins functions: argument to parameter, call to return. What is not followed stays unknown, with its reason and the exact expression.

## What `held` needs

A value that chooses the row is who asks, or it was compared and somebody who fails the comparison gets no further. The second part is read from the source and not assumed:

| Condition | Near miss that is not `held` |
| --- | --- |
| The refusal is sure to meet whoever lacks the row. Every test on the way to it is worked out for that person | `!mine && body.strict`, `if (mine) return 403`, `!body.title \|\| used`, a `case` |
| Whoever else the refusal lets through has a right that is seen to be one: a staff role, `isStaff(user)`, `canEdit(user, row)` | `!mine && user.plan !== 'free'`, `!mine && !user.banned`, `!mine && !isGuest(user)` |
| It comes before the write, ends the request, and nothing swallows it | A `return` in a callback, a `catch` that goes on, `Promise.allSettled`, `any` or `race`, a second function of `.then`, a write in the `finally` or the `catch` |
| The caller uses what the helper says, and waits for it. "No" can be nothing, `ok: false` or a word | `!canRead(…)` without `await`, `!result` for `{ ok: false }` |
| It was this call of the helper | `load(a)` is checked and `load(b)` is changed |
| A person without the row gets no row | `COUNT(*)`, `EXISTS`, `.all()`, a list from `Promise.all` |
| The comparison in the statement has to match | `(owner = ?) = 0`, `CASE`, one arm of a `UNION`, a scalar query of a role |
| An insert cannot take over a row | `ON CONFLICT(id) DO UPDATE` without the holder in the key or the condition, `OR REPLACE` |
| The column says whose the row is | `updated_by_user_id`, `actor_user_id`, `page_token` |
| The two columns name the same thing. A foreign key of the column decides before a similar name | `target_id` in two tables, the keys of `companies` and `projects` |

If one of them is not shown, the row is `unsettled`, or the verdict has incomplete evidence and `open` says why. A new row that is the caller's and points to another record that nobody checked stays `held`, with incomplete evidence.
[150 handlers](../../src/workflows/map/test/held.test.ts) pin this, 89 of them from an independent reading that found 51 of 82 near misses wrongly `held`.

## Stricter rules, before and after

StudioOS at the same commit and graph as below: every fourth changing endpoint, 701 of 2,804 (`sweep 0/4`). The other three quarters were not measured with the final rules. "Last corrections" are those after a second review: rights that are seen to be one, swallowed promises, and writes in a `finally`.

| | `held` | of it with complete evidence | `no-value` | `role-only` | `other-value` | `no-check` | `unsettled` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Updates and deletes before | 884 | 884 | 135 | 224 | 19 | 102 | 507 |
| Updates and deletes after following | 789 | 789 | 135 | 226 | 24 | 92 | 605 |
| Updates and deletes after the last corrections | 768 | 768 | 135 | 228 | 24 | 94 | 622 |
| New rows before | 1,270 | 1,270 | 0 | 223 | 40 | 179 | 1,346 |
| New rows after following | 810 | 578 | 0 | 231 | 30 | 161 | 1,826 |
| New rows after the last corrections | 795 | 564 | 0 | 234 | 34 | 162 | 1,833 |

**`held` with complete evidence fell by 13% for updates and deletes, and by 56% for new rows.** That is meant. These rows are not shown to be wrong; their check is not shown.

- The last corrections took complete `held` from 35 rows, 29 of them now `unsettled`, and gave it to none. The list below was counted before them.
- 592 rows went from `held` to `unsettled`. The most frequent reason, for 363 of them, is a project that was compared without a refusal that this tool could follow. One pattern behind it is a scope helper that is given its check as an argument.
- 52 went to `role-only` or `no-check`, 51 of them new rows; an actor column alone no longer makes a row the caller's. 51 of them have incomplete evidence.
- 232 new rows stay `held` with incomplete evidence, because they also point to a record that no check was shown for.
- 89 rows are `held` now and were not before, 72 with complete evidence. Nobody has read them one by one. The caller's use of a helper's answer is read now, and a value is followed through the one call that is meant.
- Of the 294 changes and new rows of owned tables that are `other-value` or `no-check` with the final rules, 293 have incomplete evidence. They are questions and not findings.
- The sweep tables in [README.md](README.md#every-changing-endpoint-of-studioos) are from before these rules.

## Following values, before and after

This is the measurement of the work that followed values, before the stricter rules above. Its `held` counts are too high for the reasons in that section.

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

These readings are older than the stricter rules, and were not repeated for them.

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

| Kind | Meaning | Updates and deletes before the stricter rules |
| --- | --- | ---: |
| `call` | The function that gives the value is not in the repository, not resolved or not read | 472 |
| `caller` | A parameter that the caller does not give, or whose caller is not known | 258 |
| `framework` | A value that the framework sets | 5 |
| `object` | A field that the object does not show, or one with a worked-out name | 163 |
| `branch` | It is a checked value on some ways only or in one of several tables, or it was compared without a refusal that was shown | 204 |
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
| A helper that says whether a row exists | It counts when the caller refuses on that answer. Beyond four steps, or with an answer of another shape, it is `branch` |
| A check of one element of a list | It says nothing about the others: `branch` |
| Recursion, more than 16 steps, more than 12 ways | `limit` |
| SQL whose text is only known at run time | `statement` |

## What never counts as a check

A name such as `user` or `projectId`; a check of a role, for a row of somebody; a check in the browser; a check after the write; a check that only some requests meet; a value that was mixed with the checked one.
The [tests](../../src/workflows/map/test/values.test.ts) pair constructs with a near miss of this list that must not be `held`.

## Limits of `held`

- **Any relation counts.** `id IN (SELECT answer_id FROM votes WHERE user_id = ?)` holds the row, although anybody may be able to vote. Which tables give a right is not known here. This is the one near miss of the 82 that is still `held` with complete evidence, and a test pins it.
- **A check in the same branch as its write** is not joined with that write, so such a row is open and not `held`.
- **Two rights in one test**, as in `!isOwner && !isMember`, hold the row only if both look at the same record.
- **A database-returning 401 helper can still be mistaken for sign-in.** The returned row needs separate evidence that it represents the authenticated actor. Opaque returns and arguments at unread call sites stay unknown.
- **A refusal inside a loop is taken to run.** With an empty list it does not.
- **A promise that is kept in a name and awaited only after the write** counts as awaited, so its refusal comes too late and is not noticed.
- **A right is known by its name.** Staff words and names such as `canEdit` are taken at their word when they are given the record; what they do is not read here. Any other field, role or call that exempts somebody leaves the row open, also where it is a real right.
- **A checked row that is changed in a `finally` or a `catch`** is open when anything before it there can refuse, also if the check stood earlier.

`bookmarkSub`, `loopEmpty` and `keptLate` in the test are known forms still labelled `held` with complete evidence. `memberElsewhere` now stays open because its successful return is opaque. Each review can discover further cases.

## Limits of the method

- `held` is about which row, not about what the caller may do with it.
- A refusal that this tool did not recognize leaves the evidence `incomplete`. It is never read as absent.
- It is a reading of source text. It certifies nothing about security.
- The sweeps name endpoints, so they stay out of Git. A concrete doubt about one goes to its owner in private.
