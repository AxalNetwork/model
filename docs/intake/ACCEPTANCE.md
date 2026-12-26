# Acceptance receipts for issues #3, #9, #21 and #22

State on 26 December 2026, for the branch `claude/loving-ride-v57ejx-knowledge` on top of `27cb9a4` in
[PR 55](https://github.com/AxalNetwork/model/pull/55). **All four issues stay open.**

**Met on synthetic data** means that a test in this repository shows it on invented records. No person or independent account has
reviewed any of it. Repeat it with:

```bash
npm run check
```

## [#3](https://github.com/AxalNetwork/model/issues/3): register and rights

| Requirement | State | Evidence |
|---|---|---|
| Duplicates, mismatched IDs, edits, removals, revoked rights, wrong folder, shortcuts; stable keys | Met on synthetic data | `src/intake/test/reconcile.test.ts`, `rights.test.ts`, `withdrawal.test.ts` |
| Every row has a disposition, no automatic join of unsure pairs | Met on synthetic data | `reconcile.test.ts`, `src/retrieval/test/register-scale.test.ts` with 500 and 500 rows |
| Denied, unmatched and withdrawn files are never opened or hashed | Met on synthetic data | `export.test.ts`, with a reader that counts every access |
| Rights asked again before and during each read; no way out of the folder by link, swap or size | Met on synthetic data | `export.test.ts` |
| Mass removal suspends sources and deletes nothing; explicit withdrawals go first | Met on synthetic data | `src/retrieval/test/sync.test.ts` |
| Interrupted, partial and repeated imports | Met on synthetic data | `sync.test.ts` |
| Live register read by this code | **Unavailable** | No access to Drive here. The 500, 500, 400 and 100 come from an earlier inspection |
| The 100 unmatched pairs, and rights for each document | **Open** | Needs reviewers |
| An independent reviewer traces allowed records to both sources | **Open** | Needs a reviewer |

## [#9](https://github.com/AxalNetwork/model/issues/9): retrieval

| Requirement | State | Evidence |
|---|---|---|
| Contradiction, irrelevant citation, injection, empty rights, concurrent revocation, offline restart, two sources | Met on synthetic data | `src/retrieval/test/end-to-end.test.ts`, `guards.test.ts`, `check.test.ts`, `withdrawal.test.ts` |
| Index only in a private folder; rights checked before the index is made | Met on synthetic data | `src/retrieval/test/cli.test.ts` |
| Models only from a list pinned by the host, and only while their approval lasts | Met on synthetic data | `cli.test.ts`. With the real `LocalModels` in [PR 87](https://github.com/AxalNetwork/model/pull/87) |
| Coverage over all questions beside support over given citations | Met | `citationCoverage` in `src/retrieval/evaluate.ts` |
| 98% recall in 5 | **Not met**: 108/128 (84%) | Frozen set of 25 December, now spent |
| 98% supported citations | **Not met**: 42/65 (65%) | The same set |
| Coverage of 98% | **Not met**: at most 42/128 (33%) | The same set, worked out from the figures above |
| A fresh independent set | **Open** | Needs other authors and a reviewer |
| Embedding and reranking models compared | **Unavailable** | No approved weights. Interfaces and stand-ins only |

## [#21](https://github.com/AxalNetwork/model/issues/21): memory

| Requirement | State | Evidence |
|---|---|---|
| Self-promotion, holdout import, conflicting fixes, updated dependency, withdrawn source, expired cache, poisoned summary, restore | Met on synthetic data | `src/memory/test/experience.test.ts`, `guards.test.ts`, `generations.test.ts`, `stores.test.ts` |
| Forged or missing signature, same controller, withdrawn key, review or decision, missing rights, stale symbol | Met on synthetic data, with the real policy engine | `signed.test.ts` |
| Holdout guard missing, silent, unsigned, stale, or about another set, policy or candidate | Met on synthetic data | `holdout-port.test.ts` |
| All of it wired together | Met on synthetic data | `signedMemory`, in `holdout-port.test.ts` |
| The integration test uses the new `Trust` | Done by Session 01 in [PR 79](https://github.com/AxalNetwork/model/pull/79) | `test/integration/knowledge.test.ts` there |
| The keeper of the sealed set runs `holdoutPort` | Built by Session 06 as `holdoutService` in [PR 85](https://github.com/AxalNetwork/model/pull/85). **No real guard yet** | Nobody independent has accepted the pack |
| A real lesson | **None admitted** | Needs an independent reviewer, a guard and current rights |

## [#22](https://github.com/AxalNetwork/model/issues/22): parallel research

| Requirement | State | Evidence |
|---|---|---|
| Stale results, repeats, contradictions, timeout, exhausted budget; readers cannot change the plan | Met on synthetic data | `src/research/test/research.test.ts`, `reviewed.test.ts` |
| One reader against two or three, with equal pins and total budget | Met | `bench.test.ts` |
| Denied reader, duplicates, lost claim, exhausted budget, cancellation | Met on synthetic data | `bench.test.ts` |
| Interval over tasks, and wins and losses for each question | Met | `compare.test.ts` |
| At least 30 paired tasks with a real model | **Unavailable** | No approved model. Runs without one are in [RESEARCH](RESEARCH.md#comparison) |
| Review time by real reviewers | **Unavailable** | |
| Default | **One reader** | The gate returned `keep_one` |
