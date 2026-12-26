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

Commit `920cb080b13989bc4eee25d7d8b5146d02b85971`, policy `studioos/1`, manifest
`sha256:f3342c0408d36f1fb131b1692b5964b691c3b7f52bddab0bbf5e63e5c1873531`.

| Status | Paths | | Excluded because | Paths |
| --- | --- | --- | --- | --- |
| production | 8,439 | | generated file | 1,947 |
| development-only | 12,402 | | binary extension | 690 |
| generated | 1,954 | | private record | 108 |
| unknown | 1,069 | | not on the allowlist | 82 |
| archived | 253 | | secret path | 3 |
| staged | 73 | | archive | 1 |
| disabled | 46 | | **Total excluded** | **2,831** |
| preview | 15 | | **Total admitted** | **21,420** |

The previous pin was `cac104bc9730cf2c80942a48e9d924b1fb06a669`. The new one is a fast-forward of 275 commits: 303 files added,
449 modified, none deleted or renamed. 19 of them are migrations, and five workflows changed. Tests cover deletion and renames.

## For other modules

- `citation(ref, content, context)` gives a valid shared `SourceRef` record and checks the bytes first.
- `classifier(manifest)` fits the policy engine's `classify` port. A path it did not admit gives `null`.
  Name a graph or snapshot `owner/name@<full commit>`.

## Limits

- 1,069 paths have status `unknown`, because no rule applies. A StudioOS owner should review them.
- The allowlist and status rules were written by the author of the code. Nobody else has reviewed them.
- Content scanning finds known secret formats only. Any key block is withheld, including examples in documentation.
- `classifier` refuses a folder that holds a file it would refuse alone.
