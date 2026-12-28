# GitHub reader (#10)

`src/github/read/` turns GitHub metadata into attributed records and answers two questions: are the required checks
satisfied on exactly this commit, and does related work already exist?

It was run once against real GitHub, on this repository, with read requests only: see [the receipt](#read-of-this-repository). It has not read the
StudioOS API. That needs access which only an owner can give: see [what StudioOS still needs](#what-studioos-still-needs).

## Safety

- **Reads only.** The transport accepts `GET`, one host, one repository and a fixed list of paths. Logs, comments,
  file contents and re-runs are not on the list.
- **Little is kept.** Bodies, logins, e-mail addresses, runner names and log text are never copied. Titles are
  redacted, and the store refuses a record that still looks private.
- **A failed read is a gap.** Access loss, rate limits, short pages and a moved head are all recorded. A check that was
  not seen is `unavailable`, never passed.

## Synchronizing

| Function | Reads | Continues from |
| --- | --- | --- |
| `syncIssues` | Issues, oldest change first | The last change seen, so an edit during the read skips nothing |
| `syncPulls` | Pull requests, newest change first | The interrupted page |
| `syncPull` | One pull request and its files | Starts again, and drops the files if the head moved |
| `syncHistory` | The commits from one commit back to another | The page after the last one kept |
| `syncRules`, `syncChecks`, `syncRuns`, `syncCommit` | One branch or commit | Starts again |
| `ingestEvent` | One webhook whose signature you have already checked | The delivery id |

A list can move while it is read. So a record that comes twice is counted once, the highest count that GitHub stated has to be met, and a short page that names a next one is followed.

A page and its cursor are stored in one transaction. A second identical sync adds no records.

`syncIssues` starts in 2008, not in 1970: GitHub answers an empty list for a date before it existed, and an empty list looks complete.

With a `clock`, the transport waits after a rate limit until the time that GitHub named, for one hour at most. Without one it stops and records the gap.

## Permissions

[`ENDPOINTS`](../../src/github/read/transport.ts) lists each allowed path with the permission it needs and the reason. All are read permissions of one repository:
metadata, contents (commits only), issues, pull requests, checks, commit statuses and actions. `checkPermissions` refuses a token that can write anything.

## Queries

- `commitWindow(store, from, to)` gives the commits between two commits, and `complete` is false when a parent is missing.
- A branch with no required checks gives `inconclusive`. Nobody asked for anything there, and that is not the same as everything passed.

- `pullStatus` answers for the present head of one pull request, and an earlier head never counts. It is `inconclusive` when the head was not read again in five minutes, when a merge queue or approvals are
  required, or when the branch must hold the tip of its base and nobody showed that it does.
- `contradictions` names records of one commit that cannot all be true: a check and its job with two endings, a run that passed with a failed job, a run that ended with an open job. A green check that its own job denies is
  `unavailable`. A job that is allowed to fail also shows as `run-passed-job-failed`, because GitHub's record does not say so.
- `checkStatus` returns each required check with its URL, commit, time and state. A success on another commit is listed
  under `ignoredOtherCommits` and does not count. When a commit status and checks of several apps share a name, the worst
  one counts. A rule type that is not evaluated, such as `workflows`, makes the answer `inconclusive`. A read older than five minutes is `inconclusive`.
- `relatedWork` says why each result is related. "Nothing found" counts only when `coverage.complete` is true.
  A search by path is complete only once the files of every closed pull request were read too.
- A required check whose page was not read in full, or that this commit never reported, is `unavailable` or `missing`. Neither counts as passed.
- `evaluationView` hides held-out pull requests and everything changed after a cutoff.

## Artifact import

`importArtifact` applies the twelve controls from the issue. [`artifact.ts`](../../src/github/read/artifact.ts) lists each
one with its error code, and [`artifact.test.ts`](../../src/github/read/test/artifact.test.ts) has a failing input for
each. A refused artifact stores nothing, leaves the checkpoint alone and does not change a check result.

An artifact is one zip named `axal-release-evidence`, holding one `evidence.jsonl` in canonical JSON. **StudioOS does not
publish this format today.** Its owners would have to agree to it first.

## Read of this repository

```bash
node --disable-warning=ExperimentalWarning src/github/read/qualify.ts --repository AxalNetwork/model --head SHA --branch main
```

It sends `GET` through the signed-in `gh` tool and prints a receipt with counts, answers and digests, and no title or name. The saved
[receipt](receipt-model.json) is of `bea6f997f59b5dd97d510b073c003bf77826521f`, read on 27 December 2026: 17 requests, 79 issues and 98 pull requests, every read
complete and no contradiction. Together that is 177, the highest number in use then. An earlier run on the same day, of `7cb4aa7cc8a9d5e67a666ac535a516c6b479a085`, matched GitHub's own search count and `git log`.

The first real run found three faults that the synthetic GitHub had hidden: the start date above, a branch without required checks that was
reported as satisfied, and a history that ended too early where branches had been merged. All three have tests.

## What StudioOS still needs

An owner has to give **read** access to the StudioOS API. [The procedure](LIVE.md) says which permissions, which command, what must match and when to stop. Until its receipt exists, no statement about
StudioOS's issues, checks or runs comes from this module.

## Limits

- One issue by number, one run by number, an earlier attempt of a run and the artifact list were not part of the real read. For these, and for errors and rate
  limits, field names and status codes follow GitHub's documentation as known to the author.
- The storage hosts are a fixed pattern. GitHub can change them, and imports then stop with `ARTIFACT_DESTINATION`.
- Redaction recognises known formats only. When it changes a check name, a digest of the original keeps two names apart.
