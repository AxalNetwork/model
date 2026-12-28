# First read of StudioOS: procedure

The [GitHub reader](README.md) has never read StudioOS's issues, pull requests, checks or runs. This is how to do it once somebody may. It only sends `GET`, starts no workflow and writes nothing to GitHub.

## Who decides

An owner of the AxalNetwork organization gives the access and says for how long. Without that, stop here.

## Before the read

1. **Make a credential that can only read.** Use a fine-grained token or an installed app, for `AxalNetwork/StudioOS` only, with an end date of seven days or less.

   | Permission | Level | Used for |
   | --- | --- | --- |
   | Metadata | read | The checks that a branch requires |
   | Contents | read | Commits. The reader's list of paths has no file contents |
   | Issues | read | Titles, states and labels |
   | Pull requests | read | Heads, bases and changed paths |
   | Checks | read | Check results |
   | Commit statuses | read | Commit statuses |
   | Actions | read | Runs, attempts and jobs. No logs |

   Pass what was granted to `checkPermissions`. It refuses any write level and lists what is missing.
2. **Keep the credential out of this repository, the command line and the chat.** The command reads through the signed-in `gh` tool and never sees it.
3. **Name the commits.** Write down the full SHA of the head and of the earlier commit. Never use a branch name in their place.
4. **Run the offline tests first.** They must pass on the commit of this repository that will be used:

   ```bash
   npm run check
   ```

## The read

```bash
node --disable-warning=ExperimentalWarning src/github/read/qualify.ts --repository AxalNetwork/StudioOS --head HEAD_SHA --until EARLIER_SHA --branch main --pull NUMBER > receipt-studioos.json
```

`NUMBER` is an open pull request that the owner agrees to. The receipt holds counts, states and digests of nothing private: no title, name or path.

StudioOS is much larger than this repository. One run stops after 100 pages of issues or pull requests and 10 pages of history, and says `page-limit`. **That is a partial read, not a pass.** Its records are kept in memory only, so a complete
read needs an `EvidenceStore` on disk, outside Git, and the same calls until no gap is left.

## What must be true

| Check | Compare with | Pass |
| --- | --- | --- |
| Methods | `methods` in the receipt | `GET` and nothing else |
| Issues and pull requests | GitHub's own search counts for `is:issue` and `is:pr`, read at the same time | Equal, or every difference explained by a change during the read |
| History | `git rev-list --count EARLIER_SHA..HEAD_SHA` in the mirror | Equal, and `window.complete` is true |
| Changed files | The number that the pull request shows | Equal |
| Required checks | The branch's rules page, read by the owner | Same names |
| Results | Three checks opened by a person: one passed, one failed, one skipped | Same endings on the same commit |
| Second read | `repeated` | No new record, unless something changed |
| Contradictions | `contradictions` | Each one opened and explained by a person |

## Stop, and report as it is

- **Any answer other than a read**, or a permission wider than the table.
- **`access-lost` or `not-found`.** A repository that may not be read also answers 404. Say which permission is missing. Never write "no failures" from it.
- **`rate-limited`.** Wait until the time that GitHub named. Do not start a second reader.
- **`malformed` or `attribution-mismatch`.** Keep the receipt, and add a synthetic test with the same shape before another try.
- **A title, name or address in the output.** Delete the output, and correct the redaction first.

## Afterwards

1. The owner takes the credential back.
2. A person who did not write the reader compares the receipt with the table above and signs the result on issue #10.
3. The receipt goes to `docs/github-read/`. Records, bodies and logs never do.

A receipt speaks for one repository, one commit and one time. It is no permission to merge, release or start anything.
