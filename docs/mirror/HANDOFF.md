# Repository intelligence: where the work stands

Covers #7, #8, #10 and #20. The first version was merged into the branch of pull request 42, not into `main`, without a
recorded review. A peer check by another session of the same account then reported 18 defects. They are fixed and kept as
`peer.test.ts` in each module. None of the four issues can be closed until an independent review and the merge to `main`.

## Pins

| What | Value |
| --- | --- |
| StudioOS commit indexed | `cac104bc9730cf2c80942a48e9d924b1fb06a669` |
| Commit named in the issues | `3623f3b15ad60125d276023c5792a72af5f82527` |
| Unmerged base used here | pull request 42 of this repository, at `b209fba977d2d35d855947046378cead8e4e0857` |
| Versions | policy `studioos/1`, indexer `extract/6+link/4`, diagnosis `rules/5` |

## To rebuild

Outputs are not in Git. A cold graph build takes about two minutes and 2.5 GB of memory.

```bash
npm ci && npm run check
```

```bash
node --disable-warning=ExperimentalWarning src/mirror/cli.ts sync --git-dir DIR --out DIR
```

```bash
node --disable-warning=ExperimentalWarning src/graph/cli.ts build --git-dir DIR --out DIR --commit cac104bc9730cf2c80942a48e9d924b1fb06a669
```

Raise `EXTRACTOR_VERSION` or `LINKER_VERSION` whenever their output changes, or the cache will serve old facts.

## Open

1. **Diagnosis, missing evidence.** No first run was inconclusive in every such case. `rules/5` needs a new blind set.
2. **GitHub reader on real data.** It needs read access to the StudioOS API, which this session did not have.
3. **Release evidence.** StudioOS publishes no `axal-release-evidence` artifact. Its owners must agree to the format.
4. **Agent tools.** The graph finds 95, and no inventory window measures them.
5. **Unknown paths.** 1,069 paths have no status rule.

## Reviews needed

- A person should check a sample of the graph labels and the debatable diagnosis cases. Models wrote all of them.
- Session 04 should review the source allowlist, the secret exclusions and the artifact import.
- A StudioOS owner should check the status rules and the two possible defects in the [graph notes](../graph/README.md).

## Other modules

Read, not edited, at the heads of their draft pull requests.

- Session 02's `CodeGraph` port matches `GraphQueries`. Its memory port `CodeState` also wants digests for symbols,
  dependencies and decisions. The graph does not offer those yet.
- Session 04's `classify` port is met by `classifier(manifest)` in the mirror.
- Session 05 can use the records in `src/github/read/contract.ts` as they are.
