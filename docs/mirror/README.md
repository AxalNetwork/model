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

Commit `d442e70a6d4162e7dd23ccad332da65ebe646fb1`, policy `studioos/1`, manifest
`sha256:1b7abfedc384c3b5aa136ea1a3929186637ad3f737985bd358580b792f1c113f`.

| Status | Paths | | Total | Paths |
| --- | --- | --- | --- | --- |
| production | 8,444 | | Admitted | 21,455 |
| development-only | 12,432 | | Excluded | 2,831 |
| generated | 1,954 | | **All paths** | **24,286** |
| unknown | 1,069 | | | |
| archived | 253 | | | |
| staged | 73 | | | |
| disabled | 46 | | | |
| preview | 15 | | | |

A path can have a status and still be excluded, as most generated files are. So the statuses add up to all paths.

The previous pin was `ff8f82596e4d0889904a74a712ec62a89900d7fb`. Earlier ones were `920cb080b13989bc4eee25d7d8b5146d02b85971` and `cac104bc9730cf2c80942a48e9d924b1fb06a669`.

### What changed since the previous pin

```bash
node --disable-warning=ExperimentalWarning src/mirror/cli.ts drift --git-dir DIR --out DIR --commit ff8f82596e4d0889904a74a712ec62a89900d7fb
```

33 paths are new and 73 changed. None was removed or got another status, no switch in a configuration changed, and the policy is the same.

`drift` puts each path in one group, so that a reader sees at once whether a change touches what is shipped:

| Group | Paths | Holds |
| --- | --- | --- |
| shipped | 8,444 | production |
| experimental | 88 | staged and preview |
| deprecated | 299 | archived and disabled |
| development | 12,432 | development-only |
| generated | 1,954 | generated |
| unknown | 1,069 | no status rule fits, so nothing is claimed |

No changed path is experimental or deprecated. A service in the "deprecated" group is one that the repository declares inactive. That says nothing about when it will be removed.

## For other modules

- `citation(ref, content, context)` gives a valid shared `SourceRef` record and checks the bytes first.
- `classifier(manifest)` fits the policy engine's `classify` port. A path it did not admit gives `null`.
  Name a graph or snapshot `owner/name@<full commit>`.

## Limits

- 1,069 paths have status `unknown`, because no rule applies. A StudioOS owner should review them.
- The allowlist and status rules were written by the author of the code. Nobody else has reviewed them.
- Content scanning finds known secret formats only. Any key block is withheld, including examples in documentation.
- `classifier` refuses a folder that holds a file it would refuse alone.
