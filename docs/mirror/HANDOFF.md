# Repository intelligence: where the work stands

Covers #7, #8, #10, #20, #27, #28 and #29. The first version was merged into the branch of pull request 42, not into `main`, without a
recorded review. A peer check by another session of the same account then reported 18 defects. They are fixed and kept as
`peer.test.ts` in each module. None of the seven issues can be closed until an independent review and the merge to `main`.

## Pins

| What | Value |
| --- | --- |
| StudioOS commit indexed | `ff8f82596e4d0889904a74a712ec62a89900d7fb` |
| Commit indexed before | `920cb080b13989bc4eee25d7d8b5146d02b85971` |
| Commit named in the issues | `3623f3b15ad60125d276023c5792a72af5f82527` |
| Unmerged base used here | pull request 69 of this repository, at `fb0676877775c3586a10ad373640d607904924df` |
| Versions | policy `studioos/1`, indexer `extract/9+link/8`, diagnosis `rules/10`, planner `plan/2`, trace `axal.workflow-trace/2` |

## To rebuild

Outputs are not in Git. A cold graph build takes about two minutes and 2.5 GB of memory.

```bash
npm ci && npm run check
```

```bash
node --disable-warning=ExperimentalWarning src/mirror/cli.ts sync --git-dir DIR --out DIR
```

```bash
node --disable-warning=ExperimentalWarning src/graph/cli.ts build --git-dir DIR --out DIR --commit ff8f82596e4d0889904a74a712ec62a89900d7fb
```

Raise `EXTRACTOR_VERSION` or `LINKER_VERSION` whenever their output changes, or the cache will serve old facts.

## Open

1. **Diagnosis, missing evidence.** No first run was inconclusive in every such case. `rules/9` and `rules/10` have no blind score. Session 06 made `blind-5` and `blind-6` and makes no more. The need is real failures, graded by a person.
2. **GitHub reader on real data.** It needs read access to the StudioOS API, which this session did not have.
3. **Release evidence.** StudioOS publishes no `axal-release-evidence` artifact. Its owners must agree to the format.
4. **New modules.** The [workflow map](../workflows/README.md), [request planner](../planning/README.md) and [incident timelines](../incidents/README.md) have
   never run on a real backlog, real GitHub records or a real incident.
5. **Permission in workflows.** In the last blind run the map found 14 of 15 grounds of an authorization refusal, and answered 32 of 40 access questions as labelled. No person has checked the labels. See the [workflow notes](../workflows/README.md).
6. **Venture-workflow analyst.** The check of an answer exists. Session 01 owns the profile, the policy and the report (pull request 79), Session 06 the gateway. Eight labelled cases and a grader exist; no model has been run on them. Until then the gateway keeps refusing.
7. **Unknown paths.** 1,069 paths have no status rule.

## Reviews needed

- A person should check a sample of the graph labels and the debatable diagnosis cases. Models wrote all of them, including the workflow and tool labels.
- Session 04 should review the source allowlist, the secret exclusions and the artifact import.
- A StudioOS owner should check the status rules and the two possible defects in the [graph notes](../graph/README.md).

## Other modules

Read, not edited, at the heads of their draft pull requests.

- Session 02's `CodeGraph` port matches `GraphQueries`. Its memory port `CodeState` also wants digests for symbols,
  dependencies and decisions. The graph does not offer those yet.
- Session 04's `classify` port is met by `classifier(manifest)` in the mirror.
- Session 05 can use the records in `src/github/read/contract.ts` as they are.
