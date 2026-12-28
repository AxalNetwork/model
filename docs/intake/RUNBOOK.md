# Runbook: local engineering knowledge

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

You need a register as XLSX and a `config.json` with the time of the check, purpose, folders, columns, rights decisions, reviewer
decisions on uncertain pairs, and withdrawals. `fixtures/intake/basic/` shows the form.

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
