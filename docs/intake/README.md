# Intake: register reconciliation and source rights

Turns a private source register into a manifest that says which sources may be used, and for what.
Everything not proven usable is denied. This folder implements
[issue #3](https://github.com/AxalNetwork/model/issues/3).

This repository is public. Rows, IDs, titles and links belong in the private output folder. Only the
sanitized summary, which holds counts and digests, may be published.

## Run it

Export the register as XLSX, write a config outside any Git checkout, then check the counts:

```bash
node src/intake/cli.ts count --register ~/axal-private/register.xlsx --config ~/axal-private/config.json
```

Full reconciliation:

```bash
node src/intake/cli.ts reconcile --register ~/axal-private/register.xlsx --config ~/axal-private/config.json --private-out ~/axal-private/run-1
```

The second command refuses a folder inside a Git checkout. `fixtures/intake/basic/` holds a complete
synthetic register, config and expected summary to copy the shape from. Run `npm ci` once first.

`counts.resourceIds`, `counts.evidenceIds`, `counts.exactIds` and `counts.candidateIds` are the four
numbers to compare with an earlier inspection.

## Bring the index up to date

`sync-cli.ts` does everything in one run: it reconciles the register, checks rights, applies withdrawals, and reads only what is new
or changed. See the [runbook](RUNBOOK.md), and [EXPORTS](EXPORTS.md) for the first import.

It compares the new manifest with the last one that was applied and prints counts only: documents that are new, edited, renamed,
gone, held back (with the reason, such as moved, deleted, withdrawn or unreadable) or released again. `compareManifests` lists them one by one. That list
names private keys, so it stays in the private folder.

## What decides the outcome

1. **Join.** Rows join only when the Entry ID is identical, character for character. IDs that share a
   trailing number, such as `X-001` and `X-E001`, become candidates. No signal turns a candidate into a
   link. A reviewer can, with a signed review that is bound to the two rows and to the whole register.
   They must answer to another controller than the preparer. See the [runbook](RUNBOOK.md#settle-uncertain-pairs).
2. **Provenance.** The origin, revision and locator are checked separately against file metadata read
   from Drive, not from the register. A file must sit under an approved folder with no excluded folder
   above it. Shortcuts are recorded and never followed.
3. **Rights.** Storage, indexing, retrieval (RAG), commercial use, training and redistribution are six
   separate decisions. Each needs evidence, a purpose, an expiry, and a reviewer who did not prepare it,
   and covers one exact revision. Missing means denied, and any denial wins.
4. **Revocation.** The ledger is append-only and hash-chained. An entry blocks the source and every
   use that rests on the revoked one. If it names the content digest, it also blocks copies with the same bytes.

Every register row ends with one disposition:

| Disposition | Meaning |
|---|---|
| `exact_match` | Same Entry ID on both sides |
| `adjudicated_match` | A signed and independent review accepted a candidate pair |
| `candidate_only` | Shares a trailing number, waiting for a reviewer |
| `unmatched` | Nothing on the other side |
| `ambiguous_id` | Two different live resources use this ID |
| `duplicate_row` | Exact repeat of an earlier row |
| `superseded` | Marked as replaced |
| `invalid_id` | No Entry ID |

The reliability score orders review work. It never grants a use.

## Files that can be read

| Type | A passage is cited by |
|---|---|
| Markdown and plain text, UTF-8 | Line numbers |
| PDF with a text layer | Page |
| DOCX, Google Docs | Heading and paragraph. A table row is one paragraph |
| XLSX, Google Sheets | Sheet and cell range, each value beside its column name |
| CSV (`text/csv`), TSV (`text/tab-separated-values`), UTF-8 | The same, in a sheet named `table` |

Everything else is `unsupported type`. A file that cannot be read safely is held back with one fixed sentence that never quotes it:

| Reason begins with | What to do |
|---|---|
| `text: written as UTF-16`, `text: not written as UTF-8` | Export the file again as UTF-8. The encoding is not guessed |
| `text: holds control characters` | It is no text file. Check its type in `export.json` |
| `csv: …` | The table was cut, or uses another separator or quoting. Which value belongs to which column would be a guess |
| `zip: …`, `xml: …`, `pdf: compressed data is damaged` | The file is damaged. Export it again, compare its size with the original |
| `docx: unresolved tracked changes`, `google doc: unresolved suggestions` | Accept or reject the changes in the source. That is a new revision |
| `…: too many cells`, `too much text for one document`, `pdf: too much work` | Split the document |
| `…: damaged, or not what its type says` | No reader expected this form. Convert the file and look at the result |

## Limits

- A withdrawal without a content digest does not reach copies of the file under another key. Give the digest
  from the manifest whenever it is known.
- The locator check compares files, not page or range positions within them.
- Drive has no checksum for its own Docs and Sheets. Their digest is pinned at the first authorized
  read, so until then an entry is bound to the version number and modified time only.
- Duplicate detection by content needs a checksum on both copies.
- Reviewer names are compared as text. Proving who a reviewer is belongs to the identity boundary in
  [issue #4](https://github.com/AxalNetwork/model/issues/4).
- The revocation chain detects edits and gaps. It cannot detect a missing tail unless the reader also
  knows the expected head, which later modules check.
