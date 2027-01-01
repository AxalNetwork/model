# Runbook: local engineering knowledge

Use the [review authority guide](REVIEW_AUTHORITY.md) for signed Drive rights, withdrawals and rollback checks.

How to fill, update, question, check and clean the local index. Everything private stays in one folder outside Git, here
`~/axal-private`. The commands refuse to write inside a Git checkout, through a link, or into a folder that others can write to.
A folder that others can only read is locked for them.

Run `npm ci` once. Node 22.24 or newer is needed.

## 1. Index StudioOS code

The clone is only read.

```bash
node src/retrieval/cli.ts index-code --db ~/axal-private/evidence.db --access ~/axal-private/access.json --repo ~/StudioOS --commit 3623f3b15ad60125d276023c5792a72af5f82527 --match '\.(ts|tsx|js|jsx|mjs|py|md|sql|toml|ya?ml)$'
```

About 13,000 files take a minute and 463 MB. An index made before 25 December 2026 still works, with the older passages. For a
new commit, run it again. Old commits stay until the right to them is withdrawn or ends.

## 2. Import research from Drive

For the first time, follow [EXPORTS](EXPORTS.md): practise with invented files, then take about ten approved ones.

You need a register as XLSX and a `config.json` with the time of the check, purpose, folders, columns, rights decisions and
withdrawals. Decisions on uncertain pairs are [signed separately](#settle-uncertain-pairs). `fixtures/intake/basic/` shows the form.

**With an exported folder.** Put the files in one folder with an `export.json`:

```json
{ "schemaVersion": "intake-export/1", "capturedAt": "2026-01-14T00:00:00Z", "files": [
  { "file": "files/study.docx", "locator": "<link of the file>", "revision": "<revision in the register>", "mimeType": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "parents": ["<folder id>"], "isShortcut": false, "trashed": false } ] }
```

```bash
node src/retrieval/sync-cli.ts --db ~/axal-private/research.db --register ~/axal-private/register.xlsx --config ~/axal-private/config.json --scope engineering --export ~/axal-private/export
```

**With Drive itself.** Set `AXAL_DRIVE_TOKEN` to a token with the read-only scopes `drive.readonly`, `documents.readonly` and
`spreadsheets.readonly`, and replace `--export …` with `--drive`. The code sends GET requests to three Google hosts and has no way to
change a file.

| Outcome | What to do |
|---|---|
| Exit 0 | Done. `failed` counts files that were held back, by reason |
| Exit 3, `interrupted` | Drive did not answer, the line was down, or the token ended. Run the same command again: finished files are not read twice. If one file never answers, the others are still imported |
| `the manifest would remove N of M sources` | The register or the list of approvals is probably incomplete. Those sources stay in the index and are not served until a complete run puts them back. If the removal is right, add `--max-removed-share 1` |
| `a newer manifest was already applied` | Set `asOf` in the config to the time of this check |

A denial removes the source at once, also when the register is missing or the denial is written during a run. A missing entry or approval removes it too, but if many are missing, the run stops and only
suspends them, because an empty or half-read file looks the same. A recorded denial stays
in the index: to undo one, build a new index. A file that nobody approved may stand in the folder: the run reads its
entry in `export.json`, does not open it, and counts it in `notOpened`.

### Settle uncertain pairs

Two rows whose ids differ only in spelling stay held until a reviewer signs that they are one source. **This gives no right to store, search, show or
train on it.** No command here opens a source or holds a private key.

You need `reviewers.json`: `schemaVersion` `intake-reviewers/1`, `policyVersion`, the `directory` of principals with their controllers and public
keys, and the lists `revokedKeys`, `revokedPrincipals` and `withdrawnReviews`. The host sets its digest apart from the file, in `AXAL_REVIEWERS_SHA256`.

1. **Prepare.** `pairs.json` holds both rows of each open pair and what they share. It is private.

   ```bash
   node src/intake/cli.ts pairs --register ~/axal-private/register.xlsx --config ~/axal-private/config.json --reviewers ~/axal-private/reviewers.json --as agent:preparer --private-out ~/axal-private/pairs
   ```

2. **Decide.** The reviewer writes `decided.json` with `decidedAt`, `expiresAt` and `pairs`. Each pair names both row digests, `accept` or
   `reject`, and the evidence. Pairs left out stay open.

   ```bash
   node src/intake/cli.ts draft --packet ~/axal-private/pairs/pairs.json --decided ~/axal-private/decided.json --reviewers ~/axal-private/reviewers.json --as human:reviewer --private-out ~/axal-private/pairs
   ```

3. **Sign.** The reviewer signs the printed digest on their own machine, with `attest` from `security/` and the purpose `review`. Put
   `{ "review": …, "proof": … }` into the list `reviews.json`.
4. **Verify**, then add `--reviews` and `--reviewers` to the import as well.

   ```bash
   node src/intake/cli.ts verify --register ~/axal-private/register.xlsx --config ~/axal-private/config.json --reviews ~/axal-private/reviews.json --reviewers ~/axal-private/reviewers.json
   ```

**To correct or withdraw** a review, the reviewer signs `pairWithdrawalOf(review)` with the purpose `revocation`. Add it as `withdrawal` beside the
proof, then sign a new review. The operator can also list the digest in `withdrawnReviews`. The next import holds the pair again.

**When a review ends**, its document is not shown from that moment, also if no import runs. The next import deletes the text. Sign a new review before that
date, and import once, to keep the document without a gap.

| Reason | Meaning |
|---|---|
| `unsigned` | An entry without a signature, such as the old `adjudications` in the config |
| `reviewer_not_independent` | Preparer and reviewer answer to the same controller. Another name does not help |
| `controller_differs`, `not_a_reviewer`, `reviewer_unknown`, `preparer_unknown` | The list of principals says something else |
| `signature_refused` | Wrong key, person, project or content, or a key that was revoked |
| `withdrawn`, `expired`, `not_yet_effective` | Not in force, by the date of the check **and** by the clock |
| `other_register`, `other_scope`, `other_purpose`, `other_policy`, `other_project` | Signed for something else. Any changed or added row in the register needs a new signature |
| `conflicting` | Reviewers disagree. The pair stays open until one of them takes the review back |
| `no_such_candidate`, `malformed`, `digest_differs`, `nobody_to_verify` | The review does not fit, or there is no list of reviewers |

**A withdrawal stays.** The first run that sees one writes it to `withdrawn-reviews.json`, beside `reviewers.json`. From then on an older copy of `reviews.json` or
`reviewers.json` does not put the review in force again, and neither does an older manifest. `verify` and `reconcile` print where the record ends, as
`"withdrawnReviews": "2:sha256:…"`. Set that value in `AXAL_WITHDRAWN_REVIEWS_SEEN`, apart from the file. Then a record that was deleted, cut short or put
back from an old copy stops the run. **Without that value a deleted record is not noticed.** Never write the record by hand: only a withdrawal that the
reviewer signed, or a digest in `withdrawnReviews`, gets in. A review that rejects a pair and is deleted without a withdrawal is not noticed either.

### Replaced documents

A row with the status `superseded`, or with an id under `Superseded By`, is not imported. `cli.ts reconcile` follows each one to the row that counts today, prints
how many lines do not work out under `succession`, and writes the rows to `succession.json` in the private folder.

| Reason | What to do |
|---|---|
| `successor_not_named`, `successor_missing` | Write the exact id of the new document into the register. A similar id is not taken |
| `successor_ambiguous`, `succession_loop` | Several rows, or a circle: correct the register |
| `successor_not_approved` | The new document is held back, so neither version answers. Look up why in `manifest.json` |
| `replaced_but_listed` | Another row still offers the replaced file as current. **The file is held back** (`replaced_by_other_source`) until the register says one thing |

### Who decided on the rights

A rights decision names a `preparedBy` and a `reviewer`, and one person can have two names. With `--reviewers`, an approval gives no right if

- both names answer to the same controller (`reviewer_not_independent`),
- its reviewer is not active or has no review role (`not_a_reviewer`), or
- its `project` is another one (`other_project`).

The output counts these under `rightsReviewers.refused`. `unproven` counts approvals with a name that is not in the list. They still work, so before real use set
`"knownReviewersOnly": true` in the config: then both names must be in the list and every approval must name its `project`. A denial always counts.
This check catches a second account, but not somebody who can edit the config and writes a known reviewer into it. `unsigned` counts the approvals that nobody
signed. To demand signatures, write `"rightsDecisions": "signed"` into `reviewers.json` and pin its new digest. The config cannot switch that off, and an import
that leaves out `--reviewers` while the pin is set stops. (`"known"` demands the same as `knownReviewersOnly`.) Then the reviewer runs

```bash
node src/intake/cli.ts rights --config ~/axal-private/config.json --reviewers ~/axal-private/reviewers.json --as "<reviewer>" --private-out ~/axal-private/review
```

and reads the open decisions in `rights-approval.json`. If they are right, the reviewer signs the printed digest with their own key, as for a review of pairs, and
`{ "approval": ..., "proof": ... }` goes into `rightsApprovals` in the config. The signature covers every field, so a new revision, use, purpose or end date needs
a new one. It gives no right by itself: denials, revocations and expiry count as before. A signed training approval still gives no way to train.

A changed file needs a rights decision for its new revision. Until then its old text is gone too.

`readiness` in the output says how much could answer today, in counts only:

| Field | Meaning |
|---|---|
| `sources` | Sources in the register, with those held back |
| `currentRevision` | Seen in an approved folder, in the revision that the register names |
| `ready` | May also be stored, indexed and shown for this purpose now. Only these answer |
| `reviewed` | Ready, and every decision names a reviewer |
| `endingSoon` | Ready, with a decision that ends within 30 days |
| `copies` | Files with the same bytes as another one |
| `notReady` | Reasons and how often each occurs. A source can have several |

The register has no column for the owner of a document, so `owner` always says `not_in_register`.

**Start small.** Take about ten approved files first, ask one question for each, then replace one and withdraw another. `src/retrieval/test/rehearsal.test.ts`
does exactly that with invented files in six fields of venture work, through the real command and with a new start after each step.

**After an update of the PDF reader**, PDFs are not served until the import has run again. Run the same import command with a new `asOf`. It reads the PDFs again
although they did not change. Do not edit the index by hand to avoid this.

**Held pages.** The import counts them in `heldPages`, by reason. `held.json` next to the index names the source key, revision, file digest, reader version, pages
and reasons, without any text. To look at one file:

```bash
node src/intake/pdf-cli.ts --file ~/axal-private/export/files/study.pdf --revision "<revision in the register>" --private-out ~/axal-private/review
```

`pdf-review.json` then holds the text that was found on each held page, with the exact file digest and revision. Open the PDF beside it. No command releases a
held page, and this review gives no right to store, publish or train. If the page is sound, get a clean version of the file from its author: export it again
without the overlay, or flatten the form. That is a new revision, so it needs its own rights decision. The reasons are explained in
[RETRIEVAL.md](RETRIEVAL.md#held-pages).

## 3. Ask, and check what a model says

```bash
node src/retrieval/cli.ts ask --db ~/axal-private/evidence.db --access ~/axal-private/access.json --commit 3623f3b15ad60125d276023c5792a72af5f82527 --in cloudflare-worker/ "How long do rows stay in error_logs?"
```

Exit code 3 is a refusal. Pass every answer that a model writes through `checkAnswer` before anyone reads it. About two of three
citations point at the right passage, so a person should open the citation before relying on it.

## 4. Withdraw a source

1. Add an entry to the withdrawal list with `appendRevocation`. Name the digest of the file as well, or copies stay readable.
2. Reads are blocked from the next question on, in the index, answer cache, task cache, lessons and generations.
3. Run the import again. It deletes the text first, even if the import then fails. `withdrawn.remaining` must be 0.
4. Run `purge` on memory and on every machine that holds a generation. Delete backups made earlier.

## 5. Admit a lesson

1. The keeper of the sealed set runs `holdoutPort`, and memory is opened with `signedMemory`. Without an answer nothing can be staged.
2. `stage` the lesson with its evidence.
3. A reviewer under another controller reads it, looks for overlap with sealed cases, and signs a `Review`. Store the signature with
   `ReviewProofs.put`.
4. A person signs the `memory_admission` decision, and the policy engine admits it. Then call `admit`.
5. After each new commit, call `refresh`. After each new sealed set, call `recheckHoldout`.

## 6. Measure

- `cli.ts compare` for searches. See [RETRIEVAL](RETRIEVAL.md#compare-searches).
- `benchmark` in `src/research` for one reader against two or three. Keep one until it returns `enable_several` with a real model.
- Tune on development questions only. Freeze new questions by digest first, measure once, and never commit them.

### Public synthetic long-document replay

Run `node --import ./test/support/offline.ts src/retrieval/test/document-benchmark.ts` for the committed public development pack. It uses existing lexical retrieval and makes zero model calls. The report binds exact input digests and records measured, unavailable and unrun fields. Private research and independent keeper cases follow the existing private-output rules. The opt-in source-span/context API requires current rights and preserves required correction groups within its complete-fragment budget. [Contract, limitations and measurements](DOCUMENT_INTELLIGENCE.md)

## 7. Before real use: checks that still need the real thing

These could not be done here, because there was no access to Drive and no approved model.

| Check | Passes when |
|---|---|
| Count the live register with `cli.ts count` | It shows 500, 500, 400 and 100, or every difference is explained |
| Resolve the 100 pairs | Each has a signed reviewer decision, or stays held back |
| Rights for each document | A reviewer who did not prepare it has decided storage, indexing and retrieval for the exact revision |
| One live import with `--drive` | `complete`, every failure explained, and `links.heldBack` looked at |
| A second import with no change | `unchanged` equals the first `added`, and no file is read |
| Edit, move, trash and unshare one test file each | The next import replaces or removes it |
| Stop an import halfway | The next run finishes it |
| Ten documents of each type compared by a person | Quotations and page, paragraph or cell references are right |
| Embedding and reranking models | Weights approved with a rights decision, then `compare` on a new frozen set |
| 98% recall and citation support | On a new set with at least 100 answerable questions and an independent reviewer |
