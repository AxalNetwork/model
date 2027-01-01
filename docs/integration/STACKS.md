# Joining the open pull requests

Many pull requests rest on each other, and each one is only tested alone. This tool works out what rests on what, joins the
exact commits in a folder of its own, runs all steps of CI there, and lists what a person can review next.

It never pushes, merges on GitHub, changes a setting or starts a workflow. **It approves nothing.**

- What to review next: [STACK.md](STACK.md)
- The plan: [stack-plan.json](stack-plan.json). The last result: [stack-receipt.json](stack-receipt.json)
- The order, and what owners said about shared files: [stack-order.json](stack-order.json). This is the only file here that you edit by hand

## Required test evidence

The shared [isolation inventory](../../scripts/integration/isolation.ts) lists the sandbox, GitHub handoff, runner and local
runtime confinement files. Both CI matrix jobs run it with Python and isolation required. Update the inventory in the same
review that changes a required file or a named confinement case. The ordinary portable tests and the independent
network-disabled rerun still run separately.

The reporter records leaf and suite results and finishes with Node's terminal totals. Zero executed tests, missing files
or named cases, duplicate or incomplete reports, and failed, skipped, cancelled or todo results prevent a passing
rehearsal. CI prints the isolation verdict with its commit, runtime, platform and inventory. For each rehearsal the
network-disabled run must report the same passing tests as the portable run. Reports produced before terminal results
were recorded remain historical. Run a fresh rehearsal in a new folder to use it in the current review queue.

The reporter describes an observed execution. Independent review, a qualified model and a release decision require
their own evidence. If this change must be reverted, revert the isolation command, inventory and reporter checks
together so the CI and rehearsal commands keep using the same scope.

## Repeat it

You need `gh` for the first step only. Take the snapshot after the fetch.

```bash
git fetch origin
npm run integration -- snapshot --out /tmp/snapshot.json
npm run integration -- plan --snapshot /tmp/snapshot.json
npm run integration -- rehearse
```

The last command only says what it would do. To join the commits, which takes seconds:

```bash
npm run integration -- rehearse --folder /tmp/stack
```

To also run CI on both versions of Node, name the folder of each `node` program. This takes about half an hour, and it needs
root or `sudo` for the isolation tests. A version that you do not name counts as `unavailable`, and the result is not green.

```bash
npm run integration -- rehearse --folder /tmp/stack --node22 /opt/node22/bin --node24 /opt/node24/bin --out docs/integration/stack-receipt.json
npm run integration -- report
npm run integration -- clean --folder /tmp/stack
```

`--batch <id>` limits a rehearsal to a group of the plan, and can be repeated. A group that needs an earlier one brings it along,
because each branch holds the commits it rests on.

## When it was stopped

Give the same command again. It compares the folder with its journal, throws away the half step and goes on. If the plan
changed in the meantime, it refuses with `OTHER_PLAN`: remove the folder with `clean` and start again. Logs stay in the folder
and are not for Git.

`clean` removes only a folder with a journal of this tool and a worktree of this repository.

## What it refuses

| Code | Meaning | What to do |
| --- | --- | --- |
| `HEAD_MOVED`, `BASE_MOVED`, `TREE_CHANGED` | The commits are no longer those of the plan | Take a new snapshot and make a new plan |
| `COMMIT_MISSING` | A commit is not in this clone | `git fetch origin` |
| `PARENT_MISSING`, `PARENT_CYCLE`, `PARENT_NOT_CONTAINED`, `PARENT_UNDECLARED`, `DUPLICATE_*` | The plan contradicts itself or Git | Make a new plan. Do not edit it |
| `ORDER_INVALID` | The order puts something before what it rests on | Change `stack-order.json` |
| `REPEATED_CHANGE` | Two pull requests hold copies of one commit | Their owners decide which one keeps it |
| `UNRELATED_BRANCH`, `OTHER_TARGET` | The branch shares no history with `main`, or it goes neither into `main` nor into the branch of a pull request it rests on | Ask its owner |
| `PLAN_CHANGED`, `RECEIPT_CHANGED`, `OTHER_PLAN`, `OTHER_TREE` | A file was edited, or belongs to other commits | Make it again |

## Conflicts

A pull request that does not fit is left out, together with what rests on it. The rest goes on. The report names each file and
its owner from the table in `AGENTS.md`. Only that owner resolves it. If a later pull request holds the one that failed and
fits, it brings the answer, and the report says so.

If one pull request breaks a test of the joined tree, it hides the state of all the others. Tell its owner, then write it into
`heldOut` in `stack-order.json` with its exact commit and the fault. It and what rests on it are left out, the report names
both, and the result stays red. Another commit of the same pull request is joined again without any edit.

Both sides are kept without a person only if the owner said so in `stack-order.json`, and only if neither side removed or
changed a line.

## What counts as green

- **CI:** both jobs passed for this commit, and they started after `main` got its present commit. Skipped, cancelled, open and
  missing are not green.
- **Joined test:** every pull request is in the tree, all nine steps passed on both versions, every test file gave a result,
  nothing was skipped, the required tests are among them, and both versions ran the same tests.
- **One pull request:** it is in the tree itself, and all of the rest of the line above holds. A conflict of another pull request keeps
  the result of the whole red, but does not block this one.
- **Can be reviewed:** a pull request can also be reviewed while CI is stale, open or missing, if its commit passed the joined test. The
  state of CI stays on the page, and it has to be green for the present `main` before the pull request counts as ready to merge.
- **Review:** somebody other than the author approved this commit on GitHub. All sessions share one account, so none of them
  can do that for another.

A receipt holds commits, trees, counts, durations and digests. It holds no path of the machine and no log.
