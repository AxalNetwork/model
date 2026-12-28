# Review packet: repository mirror (#7)

For a reviewer who did not write it. The author has not filled in the verdict, and issue #7 stays open until somebody does.

## What to look at

| Input | Value |
| --- | --- |
| StudioOS commit | `2a85ae8db3306a75749bc232564cf662d1b6e39a` |
| Commit before | `f1bd61044f3288f71f9638a695113aa53749cb1c` |
| Policy | `studioos/2` |
| Manifest of the commit | `sha256:5552dc3b11a4d0c29e4b44521ecc45f17c464a6ba5178340cc7cae956f45781c` |
| Manifest of the commit before | `sha256:88ee0cc9e22ff605b8f95c0e3048dd985372ef83c262551efed39f3e5a6d93af` |

The digest covers every path with its status, so a rebuild that gives the same digest gives the same classification.

## Acceptance criteria

| The issue asks for | Evidence | State |
| --- | --- | --- |
| Add, rename, deletion | `mirror.test.ts`: "reports additions, modifications, deletions, renames and type changes" | Met on fixtures |
| Divergent ref | "detects divergence, rewinds and unavailable history" | Met on fixtures |
| Symlink | "lists every tree entry and reads only admitted content" | Met on fixtures |
| Interrupted rebuild | `generations.test.ts`: "keeps the old generation when a build is interrupted at any stage" | Met on fixtures |
| Unchanged fetch | "does no reading for an unchanged fetch and gives the same digest" | Met on fixtures |
| FastAPI is development, workspace disabled, compute preview, `documentation/` authored, `docs/` generated | "separates production, preview, disabled, staged, development, generated and archived StudioOS paths" | Met on fixtures and at the commit above |
| All tree entries classified or explicitly excluded | 24,316 paths, none `unknown`. 2,831 excluded, each with a reason | Met. The rules themselves need a StudioOS owner |
| Incremental and clean manifests match | "keeps incremental and clean manifests equal over a random history"; also equal for the commit above | Met |
| No forbidden blob read, nothing run from the checkout | "never opens a blob that a path rule excludes", "runs no hook and leaves no working tree" | Met on fixtures |

## To repeat it

```bash
node --test 'src/mirror/test/*.test.ts'
```

```bash
node --disable-warning=ExperimentalWarning src/mirror/cli.ts sync --git-dir DIR --out DIR
```

`sync` takes the newest commit. If `main` has moved on, build the commit above with the [graph command](../graph/REVIEW.md), which writes the manifest too.

## Where a mistake is most likely

1. **Status rules** in `src/mirror/policy.ts`. Each rests on a sentence in StudioOS. The newest is `brand-templates`, which gives 1,069 paths a status.
2. **The secret scan** knows certain formats only.
3. **"production" means configured to ship.** Nothing here has seen a running service.

## Verdict

| Reviewer | Date | Commit of this repository | Verdict | Notes |
| --- | --- | --- | --- | --- |
| *open* | | | | |
