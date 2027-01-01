# Operating the local system

For a second operator who starts from nothing. Everything here is local. None of it deploys, restores
or rolls back StudioOS, and a passed drill says nothing about StudioOS production. For that, use the
runbooks in the StudioOS repository.

**What exists today:** the modules on [the integration page](../integration/README.md), used as libraries, and the commands below. No model
is served, no private research is loaded, and no remote service is on.

| Need | Go to |
| --- | --- |
| Something is wrong now | [Stop](#stop) |
| See what works, what needs something and what is off | [capabilities.md](capabilities.md) |
| Restore, revoke, rebuild, go back to an older model | [recovery.md](recovery.md) |
| See which rules protect `main`, and what the owner should set | [main-policy.md](main-policy.md) |
| Ask a question about the source or a failure | [questions.md](questions.md) |
| Who decides what, and what is off | [decisions.md](decisions.md) |
| Why a model may or may not be used | [admission.md](admission.md) |
| Measure a local model for the first time | [first-run.md](first-run.md) |
| Repeat and record the drills | [verification.md](verification.md) |

## Stop

```bash
npm run ops -- halt --reason "What you saw"
```

It ends every lease at once and makes every earlier approval insufficient. Anyone may run it, and running
it twice is harmless. It works without a network. It cannot stop a process that ignores its lease: end
that process, or the sandbox around it, yourself. Then run `npm run ops -- status`.
This stops the planner only. [Stop everything](recovery.md#stop-everything-that-can-act) that asks the policy engine as well.

Only a person with the `planner.resume` permission can lift a halt. No command does this yet, because
the command line cannot prove who is typing (#4).

## Install

Install Git, Node.js 22.24.0 or a newer 22.x release, or Node.js 24.24.0 or a newer 24.x release. Use npm 10.9.0 or newer. Python 3 is optional.

```bash
git clone https://github.com/AxalNetwork/model.git
```

```bash
npm ci
```

```bash
npm run doctor
```

```bash
npm run check
```

```bash
npm run ops -- init
```

```bash
npm run ops -- status
```

`npm run doctor` checks this machine and changes nothing. It also works before `npm ci` and says what is missing.
It resolves the contracts workspace from the application and checks its installed version and readable entry point without loading package code.
`npm run doctor -- commands` lists every command of the repository, and `npm run doctor -- commands graph` those with this
word. `npm ci` needs the network once, or a filled npm cache. Nothing after it does. `status` should show `ok` on
every line.

## Look before you change anything

`status` and `withdrawn` only read. They create no file, apply no migration and repair nothing, so run `status` first after
every new version of this repository. A folder without write permission is enough. If a process is writing, or was killed
while it wrote, SQLite itself may keep `state.sqlite-shm` beside its log. That is no change of the state.

Each line has a `state` and a `code`. The exit code is 1 if a line says `failed`, and 0 otherwise, also for `attention`.

| Code | Exit | Meaning, and what to do |
| --- | --- | --- |
| `OK` | 0 | Nothing |
| `HALTED` | 0 | Somebody stopped the work. `detail` names the halt |
| `PLANS_UNKNOWN` | 0 | Nobody knows how a writer ended. See `unknown` in the [error codes](#error-codes) |
| `MIGRATION_REQUIRED` | 1 | An older version made this state. [Upgrade](recovery.md#upgrade-the-state). Until then the plans are not counted |
| `SCHEMA_NEWER` | 1 | A newer version made this state. Go back to that version |
| `SCHEMA_CHANGED` | 1 | The tables do not come from this code. Do not use the file, and ask who changed it |
| `STATE_MISSING` | 1 | Wrong `--dir`, or the state is lost |
| `STORAGE_BUSY` | 1 | Somebody held the file for more than five seconds. Try again |
| `STORAGE_UNREADABLE` | 1 | No permission, or not a file |
| `STORAGE_CORRUPT` | 1 | See [damaged state](recovery.md#damaged-state) |
| `NODE_UNSUPPORTED` | 1 | Use a supported Node line from [Install](#install) |
| `NPM_UNSUPPORTED` | 1 | Install npm 10.9.0 or newer |
| `LOCK_UNREADABLE`, `WORKSPACE_MISSING` | 1 | Restore the checked-in lockfile if needed, then run `npm ci` to recreate the workspace link |

`status` used to migrate older state and then exit with 0. It now exits with 1 and leaves the state alone.

## Settings

There are no secrets and no environment variables to set.

| Option | Default | Meaning |
| --- | --- | --- |
| `--dir` | `.axal` | Folder for state and backups. Git ignores it. Use an encrypted disk |
| `--project` | `studioos-engineering` | Records of another project are refused |
| `--policy` | `policy-unset` | The policy version in force (#4) |
| `--actor` | `human:operator` | Written into the halt. A label, not proof of identity |

## Local model

No model is approved, so none is pinned. When #6 has measured one and #24 has compared it:

1. Download the files on a machine that may use the network. Keep them outside this repository.
2. Compute one digest over all files, the tokenizer and the settings, with the tool from #11.
3. Get a Decision with the action `model.pin` for exactly that digest.
4. Pin it with `ModelPins.pin`. The files are measured again before every use, and a changed, missing or
   no longer approved model is refused. Nothing falls back to another model.

## Research

Private documents never enter Git, an issue or a drill. Cite them by title only.

1. Take one exact revision into the private inventory, following `docs/intake/README.md` from #3.
2. A second person records a `rights` Decision for each use: store, index, retrieve, commercial, train,
   redistribute. A use without a decision is not allowed.
3. Only then index it (#9). Rebuild the index after every new source and every revocation.

## Error codes

`npm run doctor -- explain <CODE>` finds a row of this table, or of the other guides.

| Code | What to do |
| --- | --- |
| `MIGRATION_REQUIRED`, `MIGRATION_DRIFT` | Run `status`, then see [upgrade](recovery.md#upgrade-the-state) |
| `STATE_MISSING` | Wrong `--dir`, or the state is lost. Restore, or run `init` to start empty |
| `STORAGE_CORRUPT`, or `state` failed | Do not delete it. See [damaged state](recovery.md#damaged-state) |
| `BACKUP_MISSING`, `BACKUP_CORRUPT` | Use an older snapshot. It loses more |
| `HOLDS_REVOKED`, `TOO_OLD`, `UNREADABLE`, `INTERRUPTED` | Why `retire` lists a backup. Ask the rights owner, then delete it on every disk |
| `DIGEST_CONFLICT`, `SCHEMA_INVALID` | The id is taken by other content, or it is not valid. Use a new id with only a-z, 0-9 and - |
| `NOT_APPROVED` | The digest is not the one that was approved. Ask again, do not copy it from the snapshot |
| `REVOCATIONS_REQUIRED`, `REVOCATIONS_STALE` | Get the current list from the rights owner. It may lack [`authority`](recovery.md#restore) |
| `REVOCATION_INCOMPLETE` | Stop other processes and repeat the command |
| `TARGET_EXISTS` | Move the existing state away. Nothing is overwritten |
| `POLICY_CHANGED`, `POLICY_MISMATCH` | Made under another policy version. [Issue it again](recovery.md#a-new-policy-version) |
| `REPLAY_UNKNOWN`, `REPLAY_REFUSED` | Run the replay again. If it repeats, read the reasons in the message |
| `AUTONOMY_DISABLED`, `NOT_ACTIVATED` | Expected. Autonomy is off |
| `MODEL_CHANGED`, `MODEL_MISSING`, `EXPIRED` | See [model rollback](recovery.md#model-rollback) |
| `NO_MODEL`, `NO_ROLLBACK_TARGET` | No approved model is pinned, so none runs. Measure and approve one first |
| `DECISION_INVALID`, `REAUTHORIZATION_REQUIRED`, `AUTHORITY_UNAVAILABLE` | The approval is not valid, is older than a withdrawal, or cannot be checked now. Get a new decision |
| A step is `unknown` | Look at its worktree, then make a `step.reconcile` decision. Never just retry |

## Routine

| When | Do |
| --- | --- |
| Daily, and before every upgrade | `npm run ops -- backup --id <date>`, then copy the folder to an encrypted offline disk |
| Weekly | `npm run ops -- retire --revocations <file>`, then delete what it lists, on every disk. Not while a backup runs: it would be listed as `INTERRUPTED` |
| After every revocation | [Revoke](recovery.md#revoke), rebuild the indexes, make a new backup, delete the old ones. For a person, key, tool or connection, save `npm run ops -- withdrawn` |
| After every release of this repository | Repeat the drills |

The interval and the 30 day limit are proposals. The owner decides them, see [decisions.md](decisions.md).
