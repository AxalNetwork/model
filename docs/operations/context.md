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
if (selection.state === 'insufficient') return abstain(selection.problems);
await gateway.run({ ...request, input: { ...input, evidenceIds: selection.evidenceIds, maxEvidenceBytes: selection.maxEvidenceBytes } });
```

Always pass `maxEvidenceBytes` on. The gateway drops passages above 64 KiB in total without it.

## Rules

- A chain goes in whole or not at all. It holds everything that the claim needs and every passage that contradicts one of those.
- Mandatory chains go first. A `guard` that nobody linked to a claim is mandatory too.
- The commit and the research manifest have to match the pins. Otherwise nothing is chosen.
- Room is kept for the system text, the question, the schema, the answer and the framing. The whole prompt is counted once more at the end.
- Without a tokenizer, one byte counts as one token. That is safe for every language, and it wastes about two thirds of the window.
  A tokenizer that fails or gives an impossible count is replaced by the same bound.
- At most 64 passages are measured (`maxCandidates`), the required ones first.
- Passages are data. A selection holds their ids, and no text of theirs can become an instruction.

## Reading the result

| `state` | What to do |
| --- | --- |
| `complete` | Ask. Every mandatory chain is there |
| `partial` | Ask, and say in the answer what is missing. See `problems`, `groups` and `missing` |
| `insufficient` | Do not ask the model. Nothing was chosen |

| Omission | Meaning |
| --- | --- |
| `CONTEXT_FULL` | It did not fit |
| `GROUP_INCOMPLETE` | Another part of its chain may not be shown or does not exist |
| `CONFLICT_UNAVAILABLE` | A source that contradicts it may not be shown, so showing one side would mislead |
| `DUPLICATE`, `CANDIDATE_LIMIT` | The same place twice, or beyond the limit |
| `REVOKED`, `NOT_OBSERVED`, `WRONG_COMMIT`, `CONTENT_CHANGED` and others | This step may not see it. See `evidenceRefusal` in `src/planner/context.ts` |

## Benchmark

```bash
node test/integration/context-bench.ts
```

It takes about 12 seconds and needs no network or model. It builds 20 invented questions for each of nine situations: plain, multilingual, long lines, reordered, missing count, stale
rights, contradictory policies, best order for the older way, and a withdrawn check. Both ways always run on the same questions.
In code, `strategy: 'first-fit'` selects the older way.

180 questions with 1760 claims that the evidence could support, for each line:

| Window | Counted with | Way | Claims supported | For 1000 input tokens | Shown in part | Conflict hidden | Required evidence complete |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 4k | bound | in order | 143 | 0.57 | 63 | 2 | 20 |
| 4k | bound | chains | 1185 | 1.89 | 0 | 0 | 160 |
| 4k | tokenizer | in order | 1431 | 2.24 | 106 | 22 | 156 |
| 4k | tokenizer | chains | 1760 | 2.79 | 0 | 0 | 160 |
| 8k | bound | in order | 212 | 0.45 | 84 | 9 | 21 |
| 8k | bound | chains | 1423 | 1.13 | 0 | 0 | 160 |
| 8k | tokenizer | in order | 1712 | 1.44 | 52 | 20 | 160 |
| 8k | tokenizer | chains | 1760 | 1.51 | 0 | 0 | 160 |
| 32k | bound | in order | 260 | 0.16 | 91 | 3 | 21 |
| 32k | bound | chains | 1623 | 0.32 | 0 | 0 | 160 |
| 32k | tokenizer | in order | 1759 | 0.42 | 41 | 20 | 160 |
| 32k | tokenizer | chains | 1760 | 0.43 | 0 | 0 | 160 |

160 is the most that is possible: in 20 questions a check of access was withdrawn, and the answer is then `partial` each time.
No line is longer than its window, and the state was right for all 180 questions in each line. Choosing took 4 to 16 ms (p95) on a busy shared machine, and at most 29 passages were measured.

**How to read this.** The questions put long related text first, which is the bad case for the older way, and their sizes grow with the window. If the search
already returns the best order (`--only="best order"`), the gain is small: 136 against 112 of 200 claims at 4k with the bound, 160 against 152 at 8k, and none in the other lines.
At 32k with a tokenizer there is room for nearly everything, so only the hidden conflicts and the parts of chains differ.

## Limits

- "Supported" means that all linked evidence is in the prompt. No model was asked, so nothing is known about the quality of answers.
- The caller supplies the links between claims, evidence and contradictions. A contradiction that nobody reports is not seen.
- The search for the best combination is quick and not exhaustive. It is never worth less than taking the passages in order.
- The router of the gateway estimates one token for three bytes, so a count below that is raised to it.
- A passage inside another, longer one counts as a separate passage.

**To undo it:** use `strategy: 'first-fit'`, or call the gateway without a selection. Nothing is stored.
