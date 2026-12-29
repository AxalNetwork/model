# Request planner (#28)

`src/planning/spec/` turns a feature request, defect, refactor or dependency update into a scoped plan and a proposed
change to the StudioOS backlog. It uses written rules, with no model and no network. **It cannot write to GitHub:** no file in the module
can send anything, and every proposal says `remoteMutation: 'disabled'` and `requiresHumanReview: true`.

```bash
node --disable-warning=ExperimentalWarning src/planning/spec/cli.ts replay feature
```

Import from [`index.ts`](../../src/planning/spec/index.ts). The types are in [`contract.ts`](../../src/planning/spec/contract.ts).

| Function | Use |
| --- | --- |
| `plan(input)` | Makes one plan from the request, the repository facts, the rules and a backlog snapshot |
| `revalidate(plan, input)` | Plans again from today's facts and says what moved. Call it before anybody acts on a plan |
| `comparePlans(before, after)` | Lists what differs between two revisions, area by area |
| `graphFacts(...)`, `readConventions(...)` | Read one graph, manifest and commit |
| `reconcileBacklog(backlog, options)` | Reads the whole backlog: what waits on what, likely duplicates, and records that disagree |
| `openWorkOn(backlog, paths)` | Open issues and pull requests on some files, or `null` if the snapshot cannot rule others out |
| `issueFacts(body)`, `readClaim(...)`, `backlogFromEvidence(...)` | Build the backlog snapshot. Issue bodies and session links are not kept |

## What a plan holds

Observable behaviour, exclusions, what already exists, files to change with source references, decisions, ordered steps, migration
and reversal, access rules, required tests, acceptance criteria, risk, effort, ownership and open questions.

- **Unknown stays unknown.** A guess from words is a `candidate` file and never part of the write scope. If the graph has gaps,
  something it did not find is `not-seen`, not `absent`.
- **Tests are never dropped.** The list of existing tests is a guide. The full suite is always required, and `maySkip` is always `false`.
- **Every acceptance criterion belongs to a step** (`doneWhen`), and steps with the same `wave` do not wait on each other. A person can hand them to different writers if their files differ.
- **What a route refuses now, it must still refuse.** With a workflow trace, each refusal of a changed route becomes a criterion and a test, named by the kind of caller. A refusal whose status is not certain is also an open question.
- **A declared route is not a finished one.** If the trace shows that it answers 501 to everybody, the capability is `partial`, and a request to build it is not blocked as `already-exists`.
- **Effort counts pieces of work, not hours.** It is not calibrated against finished work.
- **StudioOS's rules are read at the pinned commit** from `AGENTS.md`, the coordinator script and the pull request template.
  A rule whose text is gone becomes an open question, and a proposal waits if the claim rules are missing.

## Where a new route goes

The planner used to guess the file from the path: `/api/deals/…` in `routes/deals.ts`. It now looks for the file that serves the nearest routes. One file is the place to write. Several are candidates and a question. With none, the guess stays.

Measured on StudioOS at `f1bd61044f3288f71f9638a695113aa53749cb1c` by a script with the same rule, which left out each of its 5,026 Worker endpoints in turn:

| | Endpoints | Right |
| --- | --- | --- |
| Guess from the path, before | 5,026 | 38% |
| One file serves the nearest routes | 3,896 | 98% |
| Several files do, and the first five are named as candidates | 1,102 | 83% hold the right one |
| Nothing is near | 28 | Not measured |

These routes exist already. How well it does on routes that people really add is not known.

## Technical brief

[`src/planning/technical/`](../../src/planning/technical/index.ts) turns a plan into what an engineer needs to start. It takes a feature request or an incident:

- **Source:** files with the definitions that others use most, each with its line.
- **Existing parts to build on**, with the reason. `here`: the file uses it already. `table`: it works on the same table. `beside`: a tenth of the files in that folder use it. `name`: only its name fits, which proves nothing.
- **Dependencies and risks:** bindings, tables, packages, waiting issues, users of what changes, and rows whose [owner is not settled](../workflows/README.md#one-tenant-or-every-row).
- **Steps** with their files, proof and undo, **tests** in the order worth running, acceptance, rollback, and what to look at after release.

```ts
import { technicalBrief, renderBrief } from '../technical/index.ts';

console.log(renderBrief(technicalBrief({ request, facts, conventions, backlog, asOf, graph })));
```

**From an incident** (`from: { incident, record }`):

- An incident is `verified` only with complete evidence of the failure itself. A lost signal gives a list of what is needed, and no plan.
- A file is named to change only for a `supported` cause of a [diagnosis record](../diagnosis/README.md) of the same release. A `possible` cause gives no fix.
- If the file changed since that release, the brief says that the fault may be gone.
- Cloudflare evidence comes only through the incident contract. The tests use synthetic readings. Without a proven release, none is blamed.
- No text of a tool, test name or message is copied into the request.

Two made-up requests against the real commit took 3 to 5 s. The feature brief named the file that serves the neighbouring refund reviews, and existing functions for the same table. The author read both briefs, and nobody else has judged one.

**For a schema change**, [CHANGE_BRIEFS.md](CHANGE_BRIEFS.md) describes the brief that walks from the migration back to the pages, with the order of release and the rollback.

## Proposals

The result is `create`, `update`, `defer` or `no-op`. A blocked plan is deferred, and `intended` says what it would have been.

| Blocker | Meaning |
| --- | --- |
| `duplicate`, `declined-before`, `already-exists` | Other work or the product may cover it, or somebody refused it before |
| `lease-held`, `lease-unknown` | The issue is claimed, or the claim could not be read. An expired claim still counts |
| `path-owned`, `path-conflict` | An open issue or pull request holds one of the files |
| `pull-files-unread`, `issue-body-unread`, `backlog-incomplete`, `backlog-stale` | A conflict could not be ruled out |
| `unclear-request`, `kind-unknown`, `subject-gone`, `too-large` | The requester must say more |
| `protected-path`, `dependency-cycle`, `conventions-missing` | The rules of the repository do not allow it, or could not be read |

Related records are ranked by what they share, and each says why. The planner tells apart the same plan, duplicate, reopened, superseded,
obsolete, sibling and merely related work.

A proposed issue carries a hidden marker with the key of its request. A repeated request finds that issue and becomes `no-op`, or
`update` if the plan changed. The key uses the names as the requester wrote them, so a later rename does not change it.

## The whole backlog

`reconcileBacklog` reports on a snapshot. It changes nothing, and each finding cites the digest and address of its records.

- **Dependencies.** Each open issue is `ready`, `waiting`, `cycle` or `unknown`, with what it waits for through other issues and what it would unblock.
  Only finished work unblocks. An issue closed as not planned does not.
  `Depends on #1, #2`, `**Dependencies** — #1 and #2` and `Blocked by: #3` are read. If the text names a dependency only in other words, the issue is `unknown`, never `ready`.
- **Likely duplicates.** Pairs of open issues with similar titles, or with common files or names. Parts of one job, linked issues and replaced issues are left out.
  `certainty` is `recorded` only if both carry the marker of one request.
- **Records that disagree.** For example a merged pull request whose issue is open, an open one for a closed issue, two for one issue, two issues that own one file, a
  replaced issue still open, and a claim on closed work.
- **A partial read is said.** With a gap or a stale snapshot, `completeness` is `partial`, and a missing finding proves nothing.

```bash
node --disable-warning=ExperimentalWarning src/planning/spec/cli.ts reconcile --backlog backlog.json --as-of 2026-12-26T12:00:00.000Z
```

2,000 synthetic records took 0.6 s.

**First run on real records, 27 December 2026.** The records were the 60 issues and 59 pull requests of this repository, with every pull request's files, read by the [GitHub reader](../github-read/README.md).
The first result was wrong: 58 of 60 open issues were called `ready`, because the reader missed the two bold forms that these issues use. After the fix, 11 are `ready`, 25 `waiting`
and 24 `unknown`. All 24 describe a dependency in words or only link a parent. No duplicate was found among 26 compared pairs. Nobody has checked the result by hand,
and StudioOS's own backlog is still unread.

## Untrusted text

Commands, orders to an agent, attempts to choose or remove a writer, private links, addresses, secrets and code blocks are dropped. `ignored`
reports the kind and the line, never the text. Issue titles get the same check. Proposed text notifies nobody, closes nothing and does not start with `S1:`.

## Compare revisions

Save two plans and compare them. A digest covers everything except the time of planning and of reading the backlog.

```bash
node --disable-warning=ExperimentalWarning src/planning/spec/cli.ts replay defect > before.json
```

```bash
node --disable-warning=ExperimentalWarning src/planning/spec/cli.ts compare before.json after.json
```

## Undo

The module stores nothing. To undo a plan, discard it. To take the module out, remove `src/planning/`, `fixtures/planning/` and this folder.

## Checked

`fixtures/planning/` holds a synthetic repository and four cases: a feature, a dependency update, a refactor and a defect.
Tests also cover a renamed module, obsolete documents, a reopened issue, repeated plans, claims, stale inputs and hostile text.

With 1,000 synthetic records, one plan took 12 ms and 7 MB more heap. It compared 50 records at most, and made one repository look-up for each at
most. From the command line, a plan against the real StudioOS commit `920cb080b13989bc4eee25d7d8b5146d02b85971` took about 2 s. That run used two requests written for this check and an
empty backlog.

## Limits

- **Only written rules read the request.** An unusual wording can hide a behaviour, or drop an ordinary line that looks like an order. A person must read the original.
- **Not run on the real backlog.** This session cannot read StudioOS issues, claims or pull requests.
- **Duplicates are found by title words, files and names.** Two issues that describe one problem in different words are not matched.
- **A marker can be copied.** Somebody who copies one into another issue can make a request look already filed. The proposal names that issue, so a reviewer can see it.
- **`plan/4` puts a new route in the file that serves its neighbours.** Plans saved by an earlier version have to be made again.
- **Access is not decided here.** Unless a [workflow trace](../workflows/README.md) supplies the guards of a route (`--trace FILE`), they are an open question.
- **Packages** are read from `package.json` only.
- **No person has reviewed** the cases or the expected results. The author of the rules wrote both.
