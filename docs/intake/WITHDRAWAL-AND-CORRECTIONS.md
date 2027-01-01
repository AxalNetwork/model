# Evidence withdrawal and deliverable corrections

Use these checks for local engineering rehearsals and operator review. Keep source material, the two authority checkpoints, and unpublished backups in separate private storage. Use a separate queue and evidence directory for each project.

## Withdrawal rehearsal

1. Confirm the affected source key, exact revision and whole-file digest against the current intake register. Record which uses were withdrawn. A digest-level withdrawal also reaches registered copies under other source keys. A retrieval withdrawal blocks retrieval and clears query-derived copies even if archival storage rights remain.
2. Update the trusted withdrawal ledger. Deny service on stores that cannot reach the current authority. For each writable retrieval store, call `fenceWithdrawals` using the verified current ledger. The persisted fence clears stored answers and rejects an older ledger across handles and restarts. Measure time to deny independently from time to clean.
3. Call `EvidenceStore.purge` and check its source, chunk, vector, answer and residual counts. Search for the marker by full text and vector and try the old citation and cache key. Recheck a known unrelated result. Use `Memory.purge` for the separate task cache and lesson database and check each store outcome, including any SQLite log it could not clear.
4. Identify every copy from intake through derived evidence. Report unknown, unavailable, legal-hold and previously exported copies in the receipt. An unanswered inventory entry counts as unknown. Collect a separate retirement receipt from the evaluation scorer or export custodian. Recheck expiry even for material with no open withdrawal.
5. Restore only an approved standalone retrieval image with a pinned digest. `restoreEvidenceBackup` cleans and checks the private staging image before it links the fresh destination. Keep readers disconnected while swapping paths and restart them with the current authority. The saved source image remains a separate holding. A stale ledger, corrupt image, unfinished SQLite sidecar, changed authority, or existing destination stops publication. If the operation is interrupted after the link, verify the destination under the current authority before deciding whether to reuse or retire it.
6. Build a redacted `withdrawalReceipt` with the current verified head, policy revision, opaque owner, observations, and timings. Escalate each residual to its custodian. Completion requires verified access denial and a zero balance for every required holding. This receipt is operational evidence for the named inventory.

| Holding | Join and verification |
| --- | --- |
| Intake source and copied extraction | Register source key and revision, plus whole-file digest for copies. The retrieval store holds chunk and location metadata. Archive originals need their own permitted-use and retention decision. |
| Lexical index, vectors and cached answers | The retrieval store joins chunks to the source key, revision and file digest. Exercise each lookup before and after the withdrawal and check SQLite residuals. |
| Lessons and task notes | The memory store uses recorded source keys and file digests. Verify lookup and the lesson tombstone and purge task notes under operator authority. |
| Evaluation derivatives | Ask the scorer to confirm source dependencies or retire affected cases. Record unavailable or unknown when the scorer cannot attest. |
| Exports and legal holds | Track approved copies by digest in a private inventory. Escalate prior exports and holds to their custodians and use verified restricted access for holds. |
| Backups | Check each image against its approved digest. Clean standalone retrieval images against the current withdrawal authority before reopening. The rehearsal also replays withdrawal into a private, pre-withdrawal lesson and task-cache copy through the public memory API. Application-wide and production memory restore still use their respective operator procedures. |

## Correction review

- Register each deliverable by opaque ID and artifact digest. Use source key, revision, file digest and locator digest for citation lineage. Retain the formula, model and policy revisions and digests needed to reproduce the conclusion. Import earlier issues with unproven provenance as partial history and leave them held.
- Bind every notice to its project, predecessor and sequence. A trusted out-of-database checkpoint and authorization port must authenticate the accepted head and the acting operator. The queue checks both and accepts duplicate notices idempotently. Replay missing notices in order when restoring.
- Review the impact list. A superseded observation may remain valid for its original date if its rights still stand. An incorrect historical calculation still requires correction. Escalate unknown lineage to the preparer or evidence custodian, and withdraw findings when their source rights end.
- Regenerate locally from current approved evidence. Stage an exact replacement digest and record an independent review with fresh rights, then link it to the old deliverable. A correction reversal opens review again. It cannot restore a withdrawn deliverable. Review state and operator actions stay in the queue, while the actual artifacts and any delivery decisions stay with their custodians.
- Restore the queue only with the current authorized withdrawal head and correction checkpoint from outside the backup. Hold reads and reports until replay reaches that checkpoint. If authority or rights cannot be established, suspend the affected outputs and escalate.

The intake handoff uses the existing manifest, source digest, and ledger exports. Session 08 owns verifying the operator inventory against the source register. The memory handoff uses `Memory.purge` and its per-store outcomes. Session 12 owns exercising those outcomes on the memory restore path. Session 01 and operations own the separate application-snapshot hook in #25. The synthetic review uses a deliberately unavailable evaluation store, an unmanaged export, and a retained backup, so its physical cleanup stays incomplete.

## Reproduce

Run from the repository root with Node 22 or 24, using a disposable private temp directory outside Git.

```sh
node --import ./test/support/offline.ts --test \
  src/research/test/corrections.test.ts src/research/test/lifecycle.test.ts \
  src/retrieval/test/withdrawal.test.ts src/retrieval/test/sync.test.ts \
  src/memory/test/withdrawal.test.ts
```

The test output includes redacted operator JSON with correction enumeration time, unresolved lineage and duplicate or missed results. The withdrawal receipt reports denial time, cleanup time and the status of each holding. Both scenarios use synthetic authority and require independent review before any change in operating procedure.
