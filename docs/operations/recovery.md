# Recovery

Halt first (`npm run ops -- halt --reason "..."`), then choose. Each section has a drill in
[`drills/manifest.json`](../../drills/manifest.json).

## What can be rebuilt

| Data | If it is lost |
| --- | --- |
| `state.sqlite`: plans, decisions, receipts, reviews, model pins | Only a backup brings it back |
| Source mirror, code graph, research index | Rebuild from the source. Never back these up |
| Model files | Download again, and compare the digest |
| Remote approvals and the remote switch | Start empty after a restore. Approve again |
| Evidence and cost records kept in another file | Not in this snapshot. #12 and #15 own those files |

A first run of a local model keeps its own state in the folder of its operator: [after a crash](first-run.md#after-a-crash).

## Back up

```bash
npm run ops -- backup --id 2026-12-24
```

This is safe while the system runs. The folder appears only when it is complete. **Write the printed
`digest` into the approval, outside the backup.** The approver compares it later.

## Upgrade the state

A new version of this repository can need new tables. `status` says so with `MIGRATION_REQUIRED` and changes nothing.

1. Stop every process that uses the state.
2. Make a backup now. An older one would lose what came after it. A backup does not change the schema.

```bash
npm run ops -- backup --id before-upgrade
```

3. Upgrade. The command refuses without a backup that verifies.

```bash
npm run ops -- upgrade --id before-upgrade
```

4. Run `status`. The halt and the number of plans must be what you expect.

`init`, `upgrade` and `revoke` refuse state that they do not know. Two commands add tables without `upgrade`: `restore`, in its
new copy, and `halt`, because a stop must never wait for a backup.

**Rehearse the way back** in an empty folder, with the older version of this repository checked out beside the new one: `init`
with the old version, `backup` and `upgrade` with the new one, then move `state.sqlite` away and go back to the older version.
Copy `state.sqlite` out of the backup folder into its place, and run `status` of the older version. The copy has the old
tables. Do this only for a rehearsal or right after a failed upgrade: a copied file is not halted, and it brings back rights
that were withdrawn since the backup. In every other case use [restore](#restore).

## Restore

You need the snapshot, its approved digest and the current revocation list from the rights owner. If the policy engine
(#4) shares the database, the list also needs `authority`: what lost its authority, by name.

1. Halt, and stop every process that uses the state.
2. Move `state.sqlite`, `state.sqlite-wal` and `state.sqlite-shm` to a private folder. Keep them. The
   restore refuses with `TARGET_EXISTS` while one of them is there, because SQLite would replay the old log.
3. Run:

```bash
npm run ops -- restore --id 2026-12-24 --approved sha256:... --revocations revocations.json
```

The result:

- is halted, under a new halt that no earlier decision can lift;
- holds no usable lease. New lease numbers are higher than any ever given out, provided the clock of this
  machine is right. Check the clock first;
- has no revoked record and no claim that rests on one;
- has ended every grant and approval of the policy engine, as a project stop does. People issue new ones;
- has forgotten everything after the snapshot, **including decisions that were revoked since**. That is
  why nothing resumes without a new decision.

If it is interrupted, no `state.sqlite` appears. Run it again.

The list has this form. An empty `revoked` or `authority` is allowed, a missing file is not:

```json
{ "project": "studioos-engineering", "asOf": "2026-12-24T12:00:00.000Z", "revoked": ["src_0123456789abcdef"],
  "authority": [{ "type": "key", "id": "writer-1-2026" }] }
```

`npm run ops -- withdrawn` prints `authority` from the state in use. Save it outside the state after every revocation: a
snapshot does not know what was withdrawn later, and a damaged state can no longer say it. If the list is lost, ask the
people who revoke, and also set `active` to false in the directory for everybody in doubt.

A restore also forgets which drafts were handed over since. Look for open drafts of an issue before anybody approves its
packet again.

## Damaged state

1. `npm run ops -- status` shows `state` as failed.
2. Move the damaged files to a private folder. They may still hold evidence, so do not delete them.
3. [Restore](#restore) the newest snapshot that verifies.
4. List what is missing: anything between the snapshot and the damage. Recorded costs from that time are
   unknown, not zero.

## No backup

Everything in the state is lost. Run `init` to start empty, then rebuild mirrors and indexes. Work that was
running must be treated as unknown. The programme owner accepts the loss in writing.

## Revoke

A source:

```bash
npm run ops -- revoke --revocations revocations.json
```

This deletes the source and every claim that rests on it, cancels open plans that cite them, and removes the
text from the database files. Then rebuild every index, make a new backup, and delete the backups that
`retire` lists. A plan that cites
one of them, running or finished, loses its free text and keeps its states, events and approved digest. The
records of tasks and reviews stay for audit. If one quotes the source, revoke that record too.

A decision or a tool: the authority (#4) stops recognising it, and the next start or write is refused.
Nothing needs a restart.

## Rebuild an index

An index is derived, so never repair one. Delete it and build it again from permitted sources at one exact
commit. Two builds from the same input have the same digest. The code graph uses `src/mirror/` and
`src/graph/` (#7, #8), and research uses `src/retrieval/` (#9).

## Model rollback

`ModelPins.rollback(reason)` goes back to the last model that is still approved and unchanged, and withdraws
every newer one. When none is left it throws `NO_ROLLBACK_TARGET` and withdraws the rejected model too. Then the
system has no model, which is safe: planning, code search and recovery do not need one. A withdrawn model
needs a decision made after the withdrawal. A restore withdraws every pinned model, because a snapshot does not
know which one was withdrawn after it. Never point it at files that nobody approved.

## Stop everything that can act

`npm run ops -- halt` stops the planner. The other modules obey the policy engine: revoke the project there. Any known
principal may sign that, also an agent. It ends every approval given so far, and a restart does not bring one back.

| Module | After the stop |
| --- | --- |
| Planner, writers | No lease, no write |
| Tools, sandbox, connector reads | The next call is refused before anything is sent |
| Autonomy register (#30) | An approved run is refused. A running one is undone |
| Cloudflare changes, on a mock only (#34) | The next step is refused. Undoing steps that are already done may finish |
| Handoff (#19) | An approved packet makes no draft |

`test/integration/stop.test.ts` shows this for one database, also after a restart. The stop cannot recall a request
that has already left. Look for it with the recovery step below.

## Start again after a crash

Do this before any new work, in one process, on one database:

1. Settle money in the [order below](#costs-after-a-crash).
2. `AutonomyEngine.recover()` undoes an unfinished run. If somebody else changed the target, the run is `unknown`, its
   target stays closed, and the class names whom to ask.
3. `OperationEngine.run(id)` for each open Cloudflare change. It reads the state and never sends a step again blindly.
4. `HandoffDesk.reconcile(...)` for a packet without an answer. It looks for the draft and does not make a second one.
5. Ask for every signed replay again. Challenges live in memory, so an older one is `REPLAY_UNKNOWN`.

Autonomy needs a new signed activation afterwards. The evidence for its class stands after a crash and is void after an incident.

## A new policy version

Grants, approvals, packets and test receipts name the version they were made under, and the old ones are refused. Issue
them again. A lesson in memory stays while the new policy still lets its decider decide. To go back to an older policy,
restore its file; its digest is in `fixtures/policy/v1/versions.json`.

## Costs after a crash

Attempts without a final receipt count their whole budget. Compare them with the ledger (#12). A charge
that nobody can determine stays unknown and needs a person. It is never set to zero.

A host program settles money in this order when it starts:

1. `ToolBroker.recover()` ends interrupted tool calls. An unsent call gets its money back. A sent call that
   costs money keeps it held, and a sent write also needs a signed decision about what happened.
2. `BudgetLedger.recover()` ends metered reservations, such as model calls.
3. `reconcileHolds(...)` from `src/operations/` gives back money that was held for work that never began.
   It lists as `unexplained` what nobody can account for, and leaves it held.

All three can be repeated and change nothing the second time. The policy engine, the broker and the ledger
must share one database. With separate files, a crash between two commits could leave money held.

## Changed evidence

A receipt whose bytes changed is quarantined at the next read and stays unreadable. Keep it, find out who
could write there, and store the original again under a new record.

## Notifications are down

Nothing local waits for them. Reports stay in the outbox and are sent later, in order, unless they expire.
While they are down nobody is told about problems, so look at `status`.
