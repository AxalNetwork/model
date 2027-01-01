# Choosing the evidence for a local model

A local model reads a few thousand tokens. The gateway alone takes passages in the order it gets them and leaves out what does not fit. A long
passage at the front can then push out a check of access, or one of two notes that disagree. `selectContext` in `src/planner/select.ts` chooses before
the gateway does (#140). It reads and grants nothing. The gateway checks rights, content, size and cost again.

## Example

```ts
const selection = await selectContext({
  task, profile, isRevoked,
  pins: { commit, manifest }, readAt: { commit: graphCommit, manifest: storeManifest },
  candidates: [{ id: 'chunk-1', role: 'guard', kind: 'studioos_source', source, text }],
  groups: [{ id: 'who-may-approve', claim: 'A sponsor of the project approves.', importance: 100, mandatory: true, needs: ['chunk-1'] }],
  contradictions: [{ a: 'chunk-7', b: 'chunk-9' }],
  missing: [{ reason: 'callers behind a dynamic name', count: null }],
  window: { contextTokens: 8192, maxOutputTokens: 1024, system, question, schema },
});
if (selection.state !== 'complete') return abstain(selection.problems);
await gateway.run({ ...request, input: { ...input, evidenceIds: selection.evidenceIds, maxEvidenceBytes: selection.maxEvidenceBytes } });
```

Always pass `maxEvidenceBytes` on. The gateway drops passages above 64 KiB in total without it.

## Rules

- Packed selection includes whole chains. Each chain holds everything its claim needs, including all sources in any connected dispute.
- Mandatory chains go first. A `guard` records an authority boundary. A `constraint` records a user requirement. Both stay mandatory even if their source is refused or appears only in an optional claim.
- The commit and the research manifest have to match the pins. Otherwise nothing is chosen.
- Room is kept for the system text, the question, the schema, the answer and the framing. The whole prompt is counted once more at the end.
- Without a tokenizer, one byte counts as one token. That is safe for every language, and it wastes about two thirds of the window.
  A tokenizer that fails or gives an impossible count is replaced by the same bound.
- At most 64 passages are measured (`maxCandidates`), the required ones first.
- Passages are data. A selection holds their ids, and no text of theirs can become an instruction.
- Packed selections have the same digest when candidate, group and contradiction order changes. Rights and content are checked again after token counting. A change to selected evidence returns `EVIDENCE_CHANGED` and an empty selection.

## Reading the result

| `state` | What to do |
| --- | --- |
| `complete` | Ask. Every mandatory chain is there |
| `partial` | Use only for claims whose evidence and authority are complete, or abstain as above. See `problems`, `groups` and `missing` |
| `insufficient` | Do not ask the model. Nothing was chosen |

| Omission | Meaning |
| --- | --- |
| `CONTEXT_FULL` | It did not fit |
| `GROUP_INCOMPLETE` | Another part of its chain may not be shown or does not exist |
| `CONFLICT_UNAVAILABLE` | A source that contradicts it may not be shown, so showing one side would mislead |
| `SELECTION_INVALIDATED` | This passage fit, but the selector discarded the prompt when other selected evidence changed |
| `DUPLICATE`, `CANDIDATE_LIMIT` | The same place twice, or beyond the limit |
| `REVOKED`, `NOT_OBSERVED`, `WRONG_COMMIT`, `CONTENT_CHANGED` and others | This step may not see it. See `evidenceRefusal` in `src/planner/context.ts` |

## Benchmark

```bash
node --import ./test/support/offline.ts test/integration/context-bench.ts
```

It takes about 12 seconds and needs no network or model. It builds 20 invented questions for each of nine situations: plain, multilingual, long lines, reordered, missing count, stale
rights, contradictory policies, best order for the older way, and a withdrawn check. Both ways always run on the same questions.
In code, `strategy: 'first-fit'` keeps the supplied passage order and suppresses incomplete disputes after packing. It can still leave parts of ordinary claim chains.

180 questions with 1760 claims that the evidence could support, for each line:

| Window | Counted with | Way | Claims supported | For 1000 input tokens | Shown in part | Conflict hidden | Required evidence complete |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 4k | bound | in order | 143 | 0.57 | 61 | 0 | 20 |
| 4k | bound | chains | 1183 | 1.89 | 0 | 0 | 160 |
| 4k | tokenizer | in order | 1431 | 2.25 | 84 | 0 | 156 |
| 4k | tokenizer | chains | 1760 | 2.79 | 0 | 0 | 160 |
| 8k | bound | in order | 212 | 0.45 | 75 | 0 | 21 |
| 8k | bound | chains | 1423 | 1.13 | 0 | 0 | 160 |
| 8k | tokenizer | in order | 1712 | 1.44 | 32 | 0 | 160 |
| 8k | tokenizer | chains | 1760 | 1.51 | 0 | 0 | 160 |
| 32k | bound | in order | 260 | 0.16 | 88 | 0 | 21 |
| 32k | bound | chains | 1621 | 0.32 | 0 | 0 | 160 |
| 32k | tokenizer | in order | 1759 | 0.42 | 21 | 0 | 160 |
| 32k | tokenizer | chains | 1760 | 0.43 | 0 | 0 | 160 |

160 is the most that is possible: in 20 questions a check of access was withdrawn, and the answer is then `partial` each time.
No selection exceeded its window, and the state matched all 180 fixture expectations in each line. With the byte bound, packed mean input sizes were 3,479, 6,970 and 27,957 tokens for 4k, 8k and 32k. With the fixture tokenizer they were 3,503, 6,459 and 22,591. Peak context usage including reserved output was 4,091, 8,187 and 32,725 tokens across the two counting methods. Packed p95 selection time was 19.6 to 27.3 ms while the full offline suite ran in the same workspace. At most 28 candidates were counted.

Packed yielded no refusals. In-order refused 139, 127 and 125 cases with the byte bound at 4k, 8k and 32k respectively, and none with the fixture tokenizer.

The questions often put long related text first, and their sizes grow with the window. Use `--only="best order"` to measure the narrower gain when retrieval already puts the most useful passages first. The tokenizer in this benchmark is scripted.

## Limits

- "Supported" means that all linked evidence is in the prompt. No model was asked, so nothing is known about the quality of answers.
- The caller supplies the links between claims, evidence and contradictions. A contradiction that nobody reports is not seen.
- The search for the best combination is quick and not exhaustive. The caller must report which passages are guards or constraints and which evidence it knows is missing.
- The router of the gateway estimates one token for three bytes, so a count below that is raised to it.
- A passage inside another, longer one counts as a separate passage.

To roll back these selector changes, revert the planner context commit. The selector holds no persistent state.
