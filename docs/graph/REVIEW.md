# Review packet: source graph (#8)

For a reviewer who did not write it. The author has not filled in the verdict, and issue #8 stays open until somebody does.

## What to look at

| Input | Value |
| --- | --- |
| StudioOS commit | `2a85ae8db3306a75749bc232564cf662d1b6e39a` |
| Indexer | `extract/12+link/11` |
| Graph of the commit | `sha256:cab5bd1c8ef331ea90d3ec378fc5390a4c57fcb527d309f92477a8ca0bb5950a` |
| Graph of the commit before, `f1bd61044f32` | `sha256:a064c39617452fc73e42d5421ce6c8db07d51c034c9a5685aa9257a3606527d8` |
| Commit of the labels, `inventory` and `holdout` | `cac104bc9730cf2c80942a48e9d924b1fb06a669` |
| Commit of the labels, `tools` | `920cb080b13989bc4eee25d7d8b5146d02b85971` |

## Acceptance criteria

| The issue asks for | Evidence | State |
| --- | --- | --- |
| Incremental equals a full rebuild | The commit above, built from the one before it and with `--full`: the same digest. "bringing a graph forward gives the same rows as a clean build, over a long random history" | Met |
| Aliases | "callers are found through aliases and barrels, and test callers are kept apart by path" | Met on fixtures |
| Dynamic imports | "dynamic imports: constant, built from a path, and unknown" | Met on fixtures |
| A generated file that is absent | "routes resolve through written mounts and through the absent generated registry" | Met on fixtures |
| Same-name symbols | "same-name symbols are ambiguous until a path is given" | Met on fixtures |
| Moved files | "a rename invalidates its dependants, and only those are linked again" | Met on fixtures |
| No false match from the browser app to the development backend | "frontend requests reach Worker routes and never the FastAPI development app" | Met on fixtures |
| 95% of symbols | First hold-out run 99.6%, now 100% | Met. No person has checked the labels |
| 90% of dependencies | First hold-out run 96.6%, now 97.6% | Met, with the same caveat |
| Precision, unresolved counts and source links published | [README](README.md) | Met |
| Zero fabricated edges | See below | **Not proved** |

**About "zero fabricated edges".** On the hold-out, 19 links have no label: 7 calls, 7 of SQL, 4 of variables and 1 of a test. The [accuracy notes](README.md#accuracy) say which differences are about labels.
1,398 links that are new in this version were compared with the text at both ends, and none was wrong. Nobody has read all two million rows, so the claim is "none known", not "none".

## To repeat it

A cold build takes about three minutes and 2.5 GB of memory.

```bash
node --disable-warning=ExperimentalWarning src/graph/cli.ts build --git-dir DIR --out DIR --commit 2a85ae8db3306a75749bc232564cf662d1b6e39a --full
```

```bash
node --test 'src/graph/test/*.test.ts'
```

For the scores, build the commit of the labels first.

```bash
node --disable-warning=ExperimentalWarning src/graph/score.ts --graph DB --inventory fixtures/graph/holdout --misses
```

## What is still missing in the graph

- 712 links from decisions to files, 691 of them to files that are gone. They cannot be resolved without guessing.
- 152 table reads and 30 writes outside tests, most of them with a computed table name.
- 176 variables of scripts that no workflow sets, and 101 variables of the source that no configuration and no type names.
- 18 requests of the browser app: 9 have a computed URL, 2 a computed method, 4 fit several routes, and 3 match none.
- 744,183 method calls on values of unknown type. They are counted, and no link is claimed.

## Verdict

| Reviewer | Date | Commit of this repository | Verdict | Notes |
| --- | --- | --- | --- | --- |
| *open* | | | | |
