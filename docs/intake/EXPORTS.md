# Import approved research exports, step by step

For the operator who brings the first Axal VC research documents into the local index. The [RUNBOOK](RUNBOOK.md) explains every setting. This page is the
order of work, with a practice run.

**No real document has been imported.** This repository holds no research text, no access to Drive and no permission to use a document. Nothing here trains a
model, and no command here uses the network.

## 1. Practise with invented files

Do this once on the machine that will hold the index. It takes a minute. The folder must not exist yet, and must lie outside every Git checkout.

<!-- practice:begin. src/retrieval/test/practice.test.ts runs these commands. -->
Make the folder, count the register, import, and ask. The answer is 2.1%, from revision `r1`.

```bash
node src/retrieval/test/practice.ts ~/axal-practice
node src/intake/cli.ts count --register ~/axal-practice/register.json --config ~/axal-practice/config.json
node src/retrieval/sync-cli.ts --db ~/axal-practice/research.db --register ~/axal-practice/register.json --config ~/axal-practice/config.json --scope practice --now 2026-01-20T00:00:00Z --export ~/axal-practice/export
node src/retrieval/cli.ts ask --db ~/axal-practice/research.db --access ~/axal-practice/access.json --commit 0000000000000000000000000000000000000000 --now 2026-01-20T00:00:00Z "What is the management fee of Fund Alder?"
```

One file has no rights decision. The import does not open it, counts it in `quarantineReasons`, and this question is refused with exit code 3:

```bash
node src/retrieval/cli.ts ask --db ~/axal-practice/research.db --access ~/axal-practice/access.json --commit 0000000000000000000000000000000000000000 --now 2026-01-20T00:00:00Z "What does the chief of Orvane earn a year?"
```

Now a file changes, with a decision for its new revision. After the import (`replaced` is 1) the answer is 1.9%, from `r2`.

```bash
node src/retrieval/test/practice.ts ~/axal-practice changed
node src/retrieval/sync-cli.ts --db ~/axal-practice/research.db --register ~/axal-practice/register.json --config ~/axal-practice/config.json --scope practice --now 2026-01-20T00:00:00Z --export ~/axal-practice/export
node src/retrieval/cli.ts ask --db ~/axal-practice/research.db --access ~/axal-practice/access.json --commit 0000000000000000000000000000000000000000 --now 2026-01-20T00:00:00Z "What is the management fee of Fund Alder?"
```

Last, a file is withdrawn. The question is refused at once, before any import. The import then deletes the text: `removed` is 1 and `withdrawn.remaining` is 0.

```bash
node src/retrieval/test/practice.ts ~/axal-practice withdrawn
node src/retrieval/cli.ts ask --db ~/axal-practice/research.db --access ~/axal-practice/access.json --commit 0000000000000000000000000000000000000000 --now 2026-01-20T00:00:00Z "Up to how many euros is a hotel night on a business trip paid?"
node src/retrieval/sync-cli.ts --db ~/axal-practice/research.db --register ~/axal-practice/register.json --config ~/axal-practice/config.json --scope practice --now 2026-01-20T00:00:00Z --export ~/axal-practice/export
```
<!-- practice:end -->

Without `--now` the practice decisions have ended and nothing is served. **For real files leave `--now` out**, so that the clock of the machine decides.

## 2. Before a real file is copied

Each row needs a person. If one is missing, stop there.

| Needed | From whom |
|---|---|
| The register as XLSX, with id, link, title, revision, status and successor | Its owner |
| Permission to copy these documents to this machine | The owner of the documents |
| For each document and exact revision, a decision on storage, indexing and retrieval, for one named purpose and with an end date | A reviewer who did not prepare it and answers to another controller |
| The folders that are approved, and those inside them that are not | The owner of the documents |

**Storage, indexing, retrieval, commercial use, training and redistribution are six decisions.** None follows from another. Read access to a folder in Drive is none of them.

## 3. Prepare the private folder

1. Make a folder outside Git that only you can open: `mkdir -m 700 ~/axal-private`.
2. Export about ten approved files into `~/axal-private/export/files`, over as many types and subjects as you can.
3. Write `export.json` as the [RUNBOOK](RUNBOOK.md#2-import-research-from-drive) shows. Copy link, revision and folders from Drive at the time of the export, not from the register:
   the import compares the two, and a copy would hide a difference.
4. Write `config.json` with `asOf`, purpose, folders, columns, decisions and withdrawals. The practice folder has a filled one. Remove its invented decisions.
5. Write `access.json` for the people or programs that ask, with the same purpose and scope.

Do not commit, attach or paste any of these files. Cite private research by its title only.

## 4. Import and check

1. Run `cli.ts count`. Compare the numbers with the register, by hand, before going on.
2. Settle [uncertain pairs](RUNBOOK.md#settle-uncertain-pairs), or leave them held.
3. Run the import as in the practice, with the real folder and without `--now`. Exit code 3 means: run it again.
4. Go through every reason in the output. Each file that is not `added` needs an explanation. Private details are in `manifest.json` and `held.json` beside the index.
5. Ask one question for each file, and open each citation in the original. Note wrong pages, paragraphs or cells.
6. Run the import again without a change. `unchanged` must equal the first `added`.
7. Change one test file, and withdraw another, as in the practice.

Go on to the rest of the register only when all ten files pass.

## 5. If something goes wrong

| What happens | What to do |
|---|---|
| A document must go now | Add the withdrawal to the config and to every `access.json`. Reads stop at the next question. Then import, and delete backups |
| The import stops with `the manifest would remove …` | Nothing is deleted. Check that register and decisions are complete |
| The index is damaged | Delete it and import again from the export. Restore the list of withdrawals first, never an older one |
| A file is held and looks sound | Get a clean export from its author. That is a new revision and needs a new decision. No command releases a held page |

## 6. What is still open

These need a person or real access. No test here stands in for them.

- The real register has not been counted by this code. The expected numbers are 500, 500, 400 and 100.
- 100 pairs whose ids do not match exactly need a signed decision each.
- Rights for each document and revision.
- PDFs from the real folder: which pages are held without need, and which are scans. There is no OCR.
- A comparison by a person of ten documents of each type with their citations.
- An independent review of the pull requests for issues 3, 21, 22, 94, 95 and 96. Checks by the same account do not count.
