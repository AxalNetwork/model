# Repository intelligence: where the work stands

Covers #7, #8, #10, #20, #27, #28 and #29. What waits for review, and in which order, is in [STACK.md](STACK.md). A peer check by another session of the same account reported 18 defects. They are fixed and kept as
`peer.test.ts` in each module. None of the seven issues can be closed until an independent review.

## Pins

| What | Value |
| --- | --- |
| StudioOS commit indexed | `2a85ae8db3306a75749bc232564cf662d1b6e39a` |
| Commit indexed before | `f1bd61044f3288f71f9638a695113aa53749cb1c` |
| Commit named in the issues | `3623f3b15ad60125d276023c5792a72af5f82527` |
| Versions | policy `studioos/2`, indexer `extract/12+link/11`, diagnosis `rules/10`, planner `plan/4`, trace `axal.workflow-trace/3` |

## To rebuild

Outputs are not in Git. A cold graph build takes about two minutes and 2.5 GB of memory.

```bash
npm ci && npm run check
```

```bash
node --disable-warning=ExperimentalWarning src/mirror/cli.ts sync --git-dir DIR --out DIR
```

```bash
node --disable-warning=ExperimentalWarning src/graph/cli.ts build --git-dir DIR --out DIR --commit 2a85ae8db3306a75749bc232564cf662d1b6e39a
```

Raise `EXTRACTOR_VERSION` or `LINKER_VERSION` whenever their output changes, or the cache will serve old facts.

## Open

1. **Diagnosis, missing evidence.** No first run was inconclusive in every such case. `rules/9` and `rules/10` have no blind score. Session 06 made `blind-5` and `blind-6` and makes no more. The need is real failures, graded by a person.
   Diagnosis records name the change that broke a commit. Their first run on 30 held-out commits put the right cause first in 18, and never called an innocent file the cause.
2. **Diagnosis, causes that look alike.** `explainFailure` weighs them against each other (issue #136). Its rules have two blind first runs, and `causal/3` has none. It needs private labels from real failures, by the protocol in `docs/diagnosis/CAUSES.md`, which comes with that issue.
3. **GitHub reader on real data.** It was run on this repository, with a [receipt](../github-read/receipt-model.json). It needs read access to the StudioOS API, which only an owner can give. [The procedure](../github-read/LIVE.md) is ready.
4. **Release evidence.** StudioOS publishes no `axal-release-evidence` artifact. Its owners must agree to the format.
5. **New modules.** The [workflow map](../workflows/README.md), [request planner](../planning/README.md) and [incident timelines](../incidents/README.md) have
   never run on StudioOS's real backlog, its GitHub records or a real incident.
6. **Permission in workflows.** On eight fresh routes the map found 151 of 210 refusals and answered 33 of 40 access questions as labelled, one of them too firmly. It does not follow a refusal that a service returns as a value. No person has checked the labels. See the [workflow notes](../workflows/README.md).
7. **Venture-workflow analyst.** The check of an answer exists. Session 01 owns the profile, the policy and the report (pull request 79), Session 06 the gateway. Eight labelled cases and a grader exist; no model has been run on them. Until then the gateway keeps refusing.
8. **Older reports.** The coverage and claims reports of the [workflow map](../workflows/README.md) are of `d442e70a6d41`.

## Reviews needed

Packets for the reviewer: [#7](REVIEW.md) and [#8](../graph/REVIEW.md).

- A person should check a sample of the graph labels and the debatable diagnosis cases. Models wrote all of them, including the workflow and tool labels.
- Session 04 should review the source allowlist, the secret exclusions and the artifact import.
- A StudioOS owner should check the status rules and the two possible defects in the [graph notes](../graph/README.md).

## Other modules

Read, not edited, at the heads of their draft pull requests.

- Session 02's `CodeGraph` port matches `GraphQueries`. Its memory port `CodeState` also wants digests for symbols,
  dependencies and decisions. The graph does not offer those yet.
- Session 04's `classify` port is met by `classifier(manifest)` in the mirror.
- Session 05 can use the records in `src/github/read/contract.ts` as they are.
