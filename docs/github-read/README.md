# GitHub reader (#10)

`src/github/read/` turns GitHub metadata into attributed records and answers two questions: are the required checks
satisfied on exactly this commit, and does related work already exist?

It has only been run against a synthetic GitHub. The session had no read access to StudioOS's API, and none was requested.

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
| `syncRules`, `syncChecks`, `syncRuns`, `syncCommit` | One branch or commit | Starts again |
| `ingestEvent` | One webhook whose signature you have already checked | The delivery id |

A page and its cursor are stored in one transaction. A second identical sync adds no records.

## Queries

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

## Limits

- Page order, status codes and field names follow GitHub's documentation as known to the author, not recorded traffic.
- The storage hosts are a fixed pattern. GitHub can change them, and imports then stop with `ARTIFACT_DESTINATION`.
- Redaction recognises known formats only. When it changes a check name, a digest of the original keeps two names apart.
