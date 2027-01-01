# Semantic retrieval replay

The default is `linked`. The ranking trials use the approved reader, manifest, current ledger, graph pin, source filters and 20-result window of the existing retrieval code. The comparison discards an arm if these conditions change while it runs, including an approval expiring on the same ledger head. Local rerankers receive only the bounded, currently readable batch. An instruction-shaped passage stays out of that batch. The regular evidence checks govern the final answer in every arm.

Run the paired development cases from the repository root with Node 22.24.0 or 24.24.0.

```sh
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts src/retrieval/test/semantic.ts > paired-retrieval.json
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts src/retrieval/test/venture.ts --stages --cases
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts src/retrieval/test/benchmark.ts
```

The paired replay uses venture sets A–D and published engineering cases. It includes a small fixture for founder objectives, investment mandates, measurement abbreviations, and engineering terminology. It records exact case IDs, per-arm ranks, source-view digests, the default stage trace and matched gains and losses. The six-set benchmark also replays E and F. All these cases are published development data.

| Arm | What it measures |
| --- | --- |
| `words` | Authorized BM25 |
| `expanded` | Existing term expansion on BM25 |
| `linked` | The default with file context, signals and a code graph when supplied |
| `intent` | Phrase and abbreviation expansion at candidate retrieval, with the default evidence gates |
| `linked + lane filter` | An explicit narrower source lane on the same engineering cases. Excluding a needed source counts as a miss |
| `dense + trigram-hash/1` | Vector-only candidate ordering using hashed character trigrams |
| `linked + trigram-hash/1` | Reciprocal rank fusion with the same vectors |
| `reranked` | The existing evidence-aware deterministic top-20 reranker |
| `linked + word-overlap/1` and the combined arm | The injected local reranker plumbing using a deterministic word-overlap score |

The stand-ins measure mechanical effects of a particular set of vectors and scores. An approved embedding or reranking model is a separate measurement. The intent arm expands an abbreviation when the question contains the abbreviation or its complete expanded phrase. It adds no document names or case-specific rules.

Top-1 checks the first returned passage against any required fact. Passage Recall@5 and Recall@20 require every expected fact to be represented in the corresponding window. MRR@20 uses the first supporting passage and assigns zero when it is absent. Citation support counts claims that have an expected citation, and citation coverage counts answerable questions whose required facts are all covered. End-to-end p95 includes answer generation by quotation and its permission checks. Sampled process RSS includes allocations from prior arms in the same process, and the isolated scale replay measures additional peak RSS separately. Embedding preparation time, indexed vectors and model calls are recorded independently of per-question latency. Model call totals include the separate ranking pass used to score retrieval.

## Development results

The default reproduced the #198 everyday-language result on venture sets A–D. It answered 10 of 117 cases correctly. Of the 107 misses, 61 were ranking errors, 34 were refusals and 12 lacked lexical overlap. The replay emits a case ID and stage for every miss.

| Arm | Top 1 | Passage Recall@5 | Passage Recall@20 | MRR@20 | Citation support | Correct answers | Correct abstentions |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Authorized BM25 | 145/270 | 206/270 | 241/270 | 0.640 | 96/118 | 96/270 | 131/150 |
| Linked default | 153/270 | 221/270 | 251/270 | 0.686 | 98/115 | 98/270 | 136/150 |
| Intent expansion | 153/270 | 221/270 | 251/270 | 0.686 | 98/115 | 98/270 | 136/150 |
| Evidence-aware reranking | 197/270 | 236/270 | 251/270 | 0.791 | 113/130 | 113/270 | 137/150 |
| Dense trigram stand-in | 76/270 | 145/270 | 202/270 | 0.403 | 39/58 | 39/270 | 138/150 |
| Hybrid trigram stand-in | 153/270 | 224/270 | 254/270 | 0.686 | 102/120 | 102/270 | 136/150 |
| Linked plus word-overlap stand-in | 123/270 | 188/270 | 251/270 | 0.573 | 80/100 | 80/270 | 137/150 |
| Hybrid plus word-overlap stand-in | 121/270 | 189/270 | 254/270 | 0.567 | 81/103 | 81/270 | 137/150 |

The table uses the returned order, before removing passages with outdated standing. The older six-set replay also reports the order after that removal. On the new seven-case fixture, intent expansion moved passage top-1 from 5/6 to 6/6 and correct answers from 1/6 to 2/6. The code-only metadata control on the engineering set returned 9/30 correct answers, compared with 30/30 under the wider default rights view. The excluded research and live questions still count in that control's denominator.

The A–D hybrid stand-in gained five correct answers and lost one compared with the default. The deterministic reranker gained 38 and lost 23. Per-case traces identify these cases. No answer-quality result here comes from approved model weights.

## Approved host benchmark

1. Obtain the separate approval for retrieval embedding or reranking, verify artifact and tokenizer digests and record the licence, purpose, validity interval, runtime, CPU/GPU, memory, and local-only execution profile. Use the existing Session 06 gateway or model shelf within its resource limits.
2. Freeze the independent case set, corpus/index, manifest and graph pin before opening the evaluation. Keep the case file, index and access file in the approved private directory. Use a disposable copy of the index for a cold preparation measurement and the same copy for a warm repeat. Keep withdrawn material out of both runs.
3. Put the host's approved registry in `AXAL_ADAPTERS`. Set `AXAL_ADAPTERS_SHA256` to the independently pinned `sha256:…` for exactly that file. Registry entries name the built-in host driver key, model ID, artifact digest and validity interval. An embedding entry also declares its dimensions. Only select the names authorized for this experiment. Keep the judge absent for a ranking comparison. Use the current real approval clock.
4. Compose the CLI in the existing trusted launcher with an explicit driver map. Replace the illustrative checkout path and import the already-approved gateway, its fixed per-call context and sensitivity from the host configuration.

```ts
import { main } from '/path/to/model/src/retrieval/cli.ts';
import { gatewayDriver } from '/path/to/model/src/retrieval/index.ts';
import { gateway, context, sensitivity } from './approved-local-gateway.ts';

process.exitCode = await main(process.argv.slice(2), {
  gateway: gatewayDriver(gateway, sensitivity, context),
});
```

A host with an existing approved shelf can pass `{ shelf: localModelsDriver(models) }` instead, with registry entries that name `shelf`. The launcher is part of the host and the command-line arguments remain data. Keep the model pinned to its local runtime. Model artifacts must already be on the approved host.

```sh
node "$AXAL_EVAL_PRIVATE/retrieval-host.ts" compare \
  --db "$AXAL_EVAL_PRIVATE/benchmark.db" \
  --access "$AXAL_EVAL_PRIVATE/access.json" \
  --commit "$AXAL_EVAL_COMMIT" \
  --cases "$AXAL_EVAL_PRIVATE/cases.json" \
  --graph "$AXAL_EVAL_PRIVATE/graph.db" \
  --models approved-embed,approved-rerank > "$AXAL_EVAL_PRIVATE/paired.log"
```

Use the full 40-character commit. Omit `--graph` for a corpus without a code graph and record that cell as unavailable. Optionally add `--compare-lanes code` to measure a predeclared metadata filter against the common rights view. Run the same command with just the embedding or reranking name if only one is approved.

A stopped run exits with status 3. Check `comparable`, the presence of every intended arm, `unavailable`, model call counts and the per-case output. A missing driver or malformed output supplies no candidate result. Condition changes discard the affected arm and stop later arms. Keep every failure and refusal in the matched report. A proposed default change requires the independently authored grouped holdout, at least ten percentage points of top-1 improvement, no material citation-support loss or new unsupported high-risk answers, and zero permission failures.

For bounded exact search, see [Scale](SCALE.md#search). To roll back the trials, keep the standard `linked` strategy and omit candidate adapters from the comparison. The index schema is unchanged.
