# Source-bound document intelligence

Refs #326 and #96. Base main is `88cbae279e3ac43690727268ca5e8d7736829be8`. This is a public synthetic development experiment. Independent review, permitted real-document measurements and approved semantic-rerank comparison remain pending.

## Existing implementation

Merged #177 introduced `pdf/2`, page visibility dispositions, private revision-bound review and invalidation of older parser output across retrieval, cached answers and memory. Merged #292 bounded document intake and added CSV/TSV. Merged #300 added long-table headers and row selection. Merged #302 improved Word and Google Docs visible text and missing-part warnings. The associated regression suites run with this change. #96 remains open for its independent review and real-document gates.

The opt-in path calls the existing `parseContent`, `ingest`, `EvidenceStore` and `find`. The public `src/intake/index.ts` and `src/retrieval/index.ts` export its contracts. `DEFAULT_STRATEGY` remains `STRATEGIES.linked`, including #215's opt-in reranker policy. The comparison explicitly uses `STRATEGIES.words` in every arm.

## Format and extraction contract

`segmentDocument(content, identity)` produces `intake-document/1`. It binds opaque source key, exact revision, project, supplied draft/final/unknown state, optional superseded revision, content digest, parser version and artifact digest. Supplied state and supersession metadata require an approved upstream adapter or reviewer. They convey no evidence rights or authenticity.

Each parent is a verified parser block. Each child records its parent, half-open UTF-16 offsets into that block, exact text, heading trail and native locator. PDF pages keep their page number. Page is null for formats whose parser supplies no page. Source offsets describe normalized visible parser text. The raw file is separately bound by its content digest. An artifact digest detects edits and grants no approval.

| Format | Structured support |
| --- | --- |
| Markdown | Explicit pipe table with a delimiter row and unique nonempty column names. Physical line, table, row and column coordinates. Repeated headers provide context and never become observations. |
| CSV/TSV | Existing bounded reader supplies rows. Exact reconstructed row, A1 row locator and source header-cell locator preserve commas, newlines and pipes inside quoted values. |
| DOCX/Google Docs | An explicitly marked header and rectangular native rows supply column, paragraph and table-row coordinates. Unmarked tables retain prose row locators. Merged, nested and irregular tables cannot establish cell citations. |
| XLSX/Google Sheets | The visible sheet grid supplies row numbers, single-cell A1 citations and the exact header cell. Hidden coordinates stay absent. Repeated headers are skipped. The structured arm holds a merged sheet or a row with an unverified cell. |
| PDF | Existing visibility-aware parser and exact page locators. PDF table columns remain unavailable. Image-only and uncertain pages remain held. |

Explicit same-row headers `Entity`, `Period` and `Unit` supply strings to cell metadata. An absent header gives null. This layer performs no currency conversion, period inference or arithmetic. Extracted values preserve source wording, including estimates and commitment qualifications. Markdown empty cells carry `missing`; a written zero stays `0`. Empty CSV cells stay absent. `verifyDocumentCell` requires the exact document, span, column, quote, entity, period and unit. A neighboring row's quote fails verification even when its number is plausible.

Malformed/ambiguous tables, incomplete visible text containing the parser's replacement marker and rows exceeding 2,400 characters yield explicit unavailable reasons in the structured arm. The source readers retain their existing caps. Structured output has a 50,000-span limit. Heading trails and table headers are limited to 400 characters, with at most 64 columns. Context input is capped at 32 documents, 20,000 spans and 2,000,000 parent-text characters before artifact copying. Unknown figures and unavailable text supply no fabricated replacement. Scans and unverifiable PDF pages remain held for local review. A saved XLSX formula result, error value or unsupported numeric display format does not supply structured evidence. Sheets replies provide displayed values only. These adapters do not calculate formulas or infer the current value behind a saved display.

## Authorized ingestion and context

`ingest` accepts an optional `experimentalDocument(entry)` callback supplying project, state and supersession metadata. The existing manifest, content digest, type, revision and before/after rights checks still apply. The source carries a private `document` artifact and row chunks. Calling `ingest` without the callback uses its existing path. An opted-in source without a verified child is quarantined with `no_verified_span` or its PDF disposition. `sourceFromIngest` can insert these chunks into the existing index. Private artifacts follow storage rights and withdrawal policy and must remain outside Git.

`assembleDocumentContext` takes a closed request with question, project, rows/parents mode, candidate limit, character and token budgets, required span keys and reviewed relationship groups. Limits are 20 candidates, 24,000 serialized fragment characters and 64 relationship groups of at most eight members. Both budgets include serialized fragment metadata. A host may inject its approved offline tokenizer and receive its identity and exact count. Without one, UTF-8 bytes supply an explicitly labeled conservative upper bound for byte-tokenizing vocabularies. Hosts using another tokenization contract must supply its counter. A missing, malformed or failed counter refuses the request. Prompt framing and output reservations require additional host accounting before any model call.

The caller's reader is pinned and narrowed to the requested project, including when that caller can read several projects. Artifacts are snapshotted before asynchronous selection. Every selected or expanded child must match a currently readable stored chunk, source key, revision, full-file digest, text, heading and locator. All children are checked again before release. Warnings accompany each fragment. Instruction-like source spans and column headings fail this evidence check. Pattern detection remains a heuristic and gives no prompt-injection immunity claim.

Parent mode expands complete prose parents. Rows already carry their column context. Reviewed correction/contradiction groups close transitively. Every required companion must pass authorization and fit with its group. A missing, withdrawn, stale, inaccessible or over-budget companion withholds the entire context. Text fragments are never shortened to fit. This preserves a linked correction or negation at a boundary. Automatic discovery of all contradictions remains unmeasured.

`extractContextCells` applies an explicit header/entity/period/unit selection to the released context. It returns all matching source revisions, raw values and source-span references. Distinct values produce `conflict`. No matching value produces `unavailable`. Models may propose extraction selectors or explain the evidence. Neither operation makes an unsupported value authoritative.

The existing store replaces a research source's previous revision. Reindexing therefore removes older source text. Separate draft and final artifacts can coexist under distinct source keys with their own exact revisions. Reviewed relationship keys bind both document digests and spans. A supersession string alone never restores stale evidence or resolves a contradiction. #177's cache/memory invalidation remains in force.

## Frozen development comparison

`fixtures/intake/long-documents/pack.json` declares eight public synthetic sources, 39 queries, 34 positive source spans, six no-answer queries and one reviewed two-artifact contradiction group. The pack includes a 120-row financial annex with repeated headers, a 100-row budget CSV, long investor memorandum, presentation text, contract and meeting transcript, plus conflicting draft/final tables. Every document and label was authored for development by the implementer. Questions deliberately share source vocabulary. There is no independent or sealed quality estimate.

The committed `development-report.json` binds the pack, source revisions, parser artifacts, ranking configuration, replay clock, measurement timestamp, evaluator and runtime. Reproduce on Node 22.24.0 with the existing lockfile.

```sh
npm ci --offline
node --import ./test/support/offline.ts src/retrieval/test/document-benchmark.ts
node --import ./test/support/offline.ts --test src/intake/test/document.test.ts src/retrieval/test/document-context.test.ts src/retrieval/test/document-benchmark.test.ts
npm run check
```

All arms use the same authorized SQLite index and lexical ranking. Fixed cuts each verified parent every 1,200 characters and omits heading metadata. Current uses existing `chunkBlocks`. Rows uses exact structured row/prose children. Parents uses the same row index with complete prose-parent context expansion. Retrieval is measured before expansion at 5 and 20. Exact full golden-span containment determines relevance. Recall counts distinct expected source/revision spans. Precision counts relevant passages among returned top-five passages, including no-answer queries. Binary nDCG@20 uses each arm's available relevant passages for its ideal ranking and averages the 33 positive queries.

| Arm | Recall@5/20 | Precision@5 | nDCG@20 | Logical SQLite bytes | Retrieval p95 ms | Context p95 ms |
| --- | --- | --- | --- | --- | --- | --- |
| Fixed | 34/34 | 34/178 | 0.9513 | 790,528 | 1.80 | not_run |
| Current | 34/34 | 34/178 | 1.0000 | 679,936 | 2.00 | not_run |
| Rows | 34/34 | 34/178 | 1.0000 | 970,752 | 2.05 | 25.56 |
| Parents | 34/34 | 34/178 | 1.0000 | 970,752 | 1.95 | 25.34 |

These wall-clock p95 measurements use 117 samples per arm, three repeats of 39 queries in one process on macOS arm64, Node 22.24.0. They include no model or network time. Logical SQLite page bytes measure the in-memory store. Resident memory and physical disk compression were not measured. The 173,209 source bytes produce 1,204,781 serialized structured-artifact bytes. Row indexes add 290,816 logical bytes, 42.77%, over current chunking. Stored artifacts are optional private replay material with their own additional cost.

Both structured arms passed 27/27 explicit cell-extraction cases, including all six no-answer cases. Their 178 released fragments matched exact parent offsets, 178/178. No false critical cell support or missing declared contradiction was observed. Current and fixed have `not_run` structured-cell extraction metrics because the baseline lacks that output contract. These counts establish deterministic extraction behavior and source binding. Model extraction accuracy and real financial correctness remain unmeasured.

Current chunking remains the default. This pack shows extra storage/context cost with equal retrieval quality. A release decision needs separately authored cases, independent source-span review, rights-approved real-document false-quarantine measurements, actual tokenizer accounting, and an approved semantic comparison when available. Any critical false support, access breach or missing required correction blocks promotion.

## PDF review and reindex handoff

Use the existing private `pdf-cli.ts` review path described in RUNBOOK.md. Bind review to exact revision and content digest. Its stdout contains counts, and held text stays in the private review file. The review grants no retrieval, training or publication rights. A clean corrected revision goes through the normal rights-gated import and reindex. Older parser text remains unavailable until reprocessed. Known conservative holds and unsupported source shapes must be recorded before broadening parser support.

## Verification receipt

On Node 22.24.0, `npm ci --offline` installed the existing nine locked packages. The lockfile SHA-256 is `11babffdd98c8f3050ae3454116f78b3658b35079c408b0ca3cd186bd59460ab`. No dependency file changed.

The eight-file targeted command in the PR passed 57/57 tests, with zero skipped. Eleven isolated-copy mutations were detected, 11/11, covering Unicode boundary preservation, header/input limits, header whitespace, adjacent quotes, wrong entities, incomplete text, project scope, budget, artifact snapshot and correction closure. These are author regression measurements.

`TMPDIR=/private/tmp npm run check` compiled 15 schemas, checked the generated files and 53 contract fixtures, scanned 1,704 files with zero problems, and passed typecheck. Full tests returned 3,711 total, 3,658 passed, one failed, 52 skipped and zero cancelled. The failure is the existing mirror M4 artifact-sync assertion requiring Linux `/proc/self/fd`. It reproduces on unchanged main. The selected main control returned five passes and that one failure. Linux CI supplies the platform verification.

An earlier run using macOS's symlinked default temporary directory returned 3,695 tests, 3,592 passed, 64 failed and 39 skipped. Canonicalizing the temporary directory resolved the runner/private-output path mismatches. Assertions and platform skip rules retain their existing behavior.

The existing chunker now preserves complete Unicode surrogate pairs at oversized line boundaries. The new regression fails before the correction and passes afterward, checking valid canonical text, exact offsets and complete coverage in both current chunks and structured children.

## Mixed-format extraction replay

The eight generated fixtures add native XLSX, DOCX and simulated Google Docs/Sheets alongside CSV, PDF and a Markdown transcript. They label 752 expected passages, 600 exact cell citations and two no-answer cases. The negative cases are a covered PDF passage and an unverified cached spreadsheet formula. The fixtures are synthetic and deliberately use unique source wording. They measure extraction and source binding, while the frozen long-document replay above measures retrieval.

```sh
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts src/intake/test/mixed-format-benchmark.ts
```

Each arm runs in a fresh process. Precision divides recovered expected passages by all matching passages, including no-answer cases. Completeness divides recovered passages by the expected total. Citation accuracy requires one matching passage with the exact native locator and uses all 752 positive cases as its denominator. Typed checks additionally require the precise cell, text, entity, period and unit. The current reader has no typed cell contract. Peak RSS includes runtime startup, fixtures and extraction through serialization, before citation grading. Processing times cover the eight extraction calls. With eight samples, p95 is their maximum. Record the platform and runtime beside the measurements.

The structured arm is opt-in. It keeps parser-supported page and paragraph citations and adds typed cell coordinates. The receipt preserves document revision and content digest, and the existing context path returns conflicting authorized values together. The replay provides no independent evidence about real document accuracy, the time/space budget of a deployment, or a semantic model.
