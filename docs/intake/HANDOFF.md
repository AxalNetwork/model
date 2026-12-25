# Handoff for issues #3, #9, #21 and #22

State on 25 December 2026. All four issues stay open. The code is not on `main`, and no independent review is recorded.

| Issue | Pull request | Guide |
|---|---|---|
| [#3](https://github.com/AxalNetwork/model/issues/3) register and rights | [41](https://github.com/AxalNetwork/model/pull/41) | [README](README.md) |
| [#9](https://github.com/AxalNetwork/model/issues/9) ingestion and retrieval | [48](https://github.com/AxalNetwork/model/pull/48) | [RETRIEVAL](RETRIEVAL.md) |
| [#21](https://github.com/AxalNetwork/model/issues/21) engineering memory | [50](https://github.com/AxalNetwork/model/pull/50) | [MEMORY](MEMORY.md) |
| [#22](https://github.com/AxalNetwork/model/issues/22) bounded research | [51](https://github.com/AxalNetwork/model/pull/51) | [RESEARCH](RESEARCH.md) |

41 is in the foundation branch of [42](https://github.com/AxalNetwork/model/pull/42). The other three were merged into each other after that, so one more
pull request from `claude/loving-ride-v57ejx-retrieval` carries them into it.

## Not done, and what each needs

| Open point | Needs |
|---|---|
| The register counts (500, 500, 400 exact, 100 candidates) were **not** rechecked | Read access to the register, or an XLSX export for the command in [README](README.md) |
| No private document has been indexed | The same access, and a reviewed rights decision for each document |
| Retrieval misses the 98% thresholds: 89.5% recall, 69.6% citation support | Better choice of passage, then a **new** held-out set. The current one has been seen |
| Embedding and reranking models were not compared | Local weights. The download host is blocked in the environment used |
| One reader against two was only simulated | An authorized local model |
| No lesson can be admitted | Signed reviews and policy rules from #4, and a holdout file from #5. See [INTERFACE](INTERFACE.md) |

## How far to trust this

Two other sessions reviewed the code by trying to break it. They reproduced 16 and 23 defects, which are fixed
and have regression tests. Both ran under the author's account, so they do not count as independent review. No
second look has been taken at the fixes themselves.

## Next steps

1. Recheck the register counts first. Everything about private sources waits for that.
2. Improve which passage is quoted, using the dev set only. It is the largest gap: the right file is usually found.
3. Have a person check the PDF reader on real documents. Its tests use small, hand-made files.
