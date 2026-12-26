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

Commit `cac104bc9730cf2c80942a48e9d924b1fb06a669`, policy `studioos/1`, manifest
`sha256:eaa8439a0a212003dd7342dcf9492cc98b7d8ffedba5204b6ffd7d1a010bd2e0`.

| Status | Paths | | Excluded because | Paths |
| --- | --- | --- | --- | --- |
| production | 8,323 | | generated file | 1,939 |
| development-only | 12,224 | | binary extension | 690 |
| generated | 1,946 | | private record | 108 |
| unknown | 1,069 | | not on the allowlist | 82 |
| archived | 253 | | secret path | 3 |
| staged | 72 | | archive | 1 |
| disabled | 46 | | **Total excluded** | **2,823** |
| preview | 15 | | **Total admitted** | **21,125** |

## For other modules

- `citation(ref, content, context)` gives a valid shared `SourceRef` record and checks the bytes first.
- `classifier(manifest)` fits the policy engine's `classify` port. A path it did not admit gives `null`.
  Name a graph or snapshot `owner/name@<full commit>`.

## Limits

- 1,069 paths have status `unknown`, because no rule applies. A StudioOS owner should review them.
- The allowlist and status rules were written by the author of the code. Nobody else has reviewed them.
- Content scanning finds known secret formats only. Any key block is withheld, including examples in documentation.
- `classifier` refuses a folder that holds a file it would refuse alone.
