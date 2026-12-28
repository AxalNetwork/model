# Repository mirror (#7)

`src/mirror/` copies StudioOS's Git history with fetch only, and describes one commit in an immutable manifest.
It never runs StudioOS code, and its Git wrapper has no push.

```bash
node --disable-warning=ExperimentalWarning src/mirror/cli.ts sync --git-dir DIR --out DIR
```

## What it keeps apart

| Fact | Field | Source |
| --- | --- | --- |
| Checked in | `path`, `blob` | The commit |
| Configured | `status`, `shipping`, `gates` | Configuration files in the same commit |
| Observed running | `DeploymentObservation` | Supplied from outside, with a date. Never derived from source |

`production` means "configured to ship at this commit". It does not mean live. An observation is
`stale` after one hour, and hosts that disagree give `contradictory`.

## StudioOS at the pinned commit

Commit `2a85ae8db3306a75749bc232564cf662d1b6e39a`, policy `studioos/2`, manifest
`sha256:5552dc3b11a4d0c29e4b44521ecc45f17c464a6ba5178340cc7cae956f45781c`.

| Status | Paths | | Total | Paths |
| --- | --- | --- | --- | --- |
| production | 8,455 | | Admitted | 21,485 |
| development-only | 13,520 | | Excluded | 2,831 |
| generated | 1,954 | | **All paths** | **24,316** |
| archived | 253 | | | |
| staged | 73 | | | |
| disabled | 46 | | | |
| preview | 15 | | | |
| unknown | 0 | | | |

A path can have a status and still be excluded, as most generated files are. So the statuses add up to all paths.

**Under `studioos/1`, 1,069 paths were `unknown`.** All of them are in `brandtemplates/`: uploaded design projects that the landing templates were recreated from.
Rule `brand-templates` now calls them development-only and vendored. It rests on a sentence in decision D8436 and one in the code of the landing templates. If either
sentence goes, the paths are `unknown` again. A path that no rule covers is still `unknown`.

Earlier pins, newest first: `f1bd61044f3288f71f9638a695113aa53749cb1c`, `d442e70a6d4162e7dd23ccad332da65ebe646fb1`, `ff8f82596e4d0889904a74a712ec62a89900d7fb`, `920cb080b13989bc4eee25d7d8b5146d02b85971` and
`cac104bc9730cf2c80942a48e9d924b1fb06a669`.

### What changed since the previous pin

```bash
node --disable-warning=ExperimentalWarning src/mirror/cli.ts drift --git-dir DIR --out DIR --commit f1bd61044f3288f71f9638a695113aa53749cb1c
```

18 paths are new and 44 changed. None was removed or got another status, and no switch in a configuration changed.

`drift` puts each path in one group, so that a reader sees at once whether a change touches what is shipped:

| Group | Paths | New | Changed | Holds |
| --- | --- | --- | --- | --- |
| shipped | 8,455 | 7 | 28 | production |
| development | 13,520 | 11 | 16 | development-only |
| experimental | 88 | 0 | 0 | staged and preview |
| deprecated | 299 | 0 | 0 | archived and disabled |
| generated | 1,954 | 0 | 0 | generated |
| unknown | 0 | 0 | 0 | no status rule fits, so nothing is claimed |

A service in the "deprecated" group is one that the repository declares inactive. That says nothing about when it will be removed.

## For other modules

- `citation(ref, content, context)` gives a valid shared `SourceRef` record and checks the bytes first.
- `classifier(manifest)` fits the policy engine's `classify` port. A path it did not admit gives `null`.
  Name a graph or snapshot `owner/name@<full commit>`.

## Limits

- A status says what the repository declares. `development-only` for `brandtemplates/` means that no code loads the files, not that nobody needs them.
- The allowlist and status rules were written by the author of the code. Nobody else has reviewed them.
- Content scanning finds known secret formats only. Any key block is withheld, including examples in documentation.
- `classifier` refuses a folder that holds a file it would refuse alone.
