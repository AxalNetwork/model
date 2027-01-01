# Limited pilot support and suspension

Use this runbook on disposable engineering state. The pilot has six incident classes, an offline diagnostic format and a simulated two-role recovery rehearsal. The service owner must approve a cohort, a private incident queue, response windows and recovery targets before admitting anyone.

## Triage and escalation

| Incident code | Proposed priority | Escalation role | Immediate action and release evidence |
| --- | --- | --- | --- |
| `service-unavailable` | Urgent | Support lead and service owner | Check local state. Suspend if state is failed, halted or has an unknown writer. Rehearse a known-good smoke question before release. |
| `stale-snapshot` | Critical | Evidence owner and service owner | Suspend the affected answer configuration. Verify the pinned release and cite the current snapshot before resumption. |
| `unsupported-claim` | Critical | Evidence owner and independent reviewer | Suspend answers and quarantine the affected evidence. Repeat the smoke question and check its citations against the release. |
| `wrong-scope` | Critical | Rights owner and service owner | Suspend answers and halt plan work. Reapply withdrawals and verify scope isolation before a human release decision. |
| `cost-stop` | Critical | Budget owner and service owner | Halt work. Reconcile held spend and unknown effects. Require fresh budget authority for the next run. |
| `restore-failed` | Critical | Recovery operator and service owner | Suspend and retain the original state, sidecars and approved backup. Verify a fresh staged restore and repeat the support checks. |

Use the pilot owner's approved private incident queue. Record when the problem was detected, the release being served, the impact class and the current suspension state. Keep source, prompts, answers, identities and raw runtime errors in the owner's restricted evidence store. No external notification is sent by these commands.

## Suspend and collect evidence

```sh
npm run ops -- suspend-ask --config <private-ask.json>
npm run ops -- halt --dir <state-dir> --reason "Pilot support suspension"
npm run ops -- support-report --dir <state-dir> --incident stale-snapshot --id <verified-backup> > <private-report.json>
npm run ops -- support-check --report <private-report.json>
```

Run the suspension command for each affected answer configuration. It updates the existing private file atomically and is safe to repeat. Coordinate with anyone editing that file. Stop or quarantine requests that already opened the old configuration. The planner halt invalidates existing leases. Stop workers that could ignore their lease and apply the separate policy stop for tool execution when necessary. [Recovery runbook](recovery.md#stop-everything-that-can-act)

The diagnostic export is opt-in. The versioned allowlist retains the Node version, report and elapsed time, aggregate status codes, the incident class and action, and digests for a local release and an optional verified backup. A release digest binds the local commit. The operator looks up the affected release privately by matching that commit to the delivery receipt. The report carries no paths, free text, identities, prompts, answers, raw logs or secrets. Its digest detects edits and conveys no authority. The importer refuses missing, stale, oversized, malformed or partial reports. Collect a new report if the old one is over 24 hours old. The response window for a pilot incident requires owner approval.

| Code | Operator action |
| --- | --- |
| `REPORT_UNSAFE` | Keep the incident suspended and collect a fresh report through the allowlisted command. |
| `REPORT_STALE` | Collect a new report with a trusted clock, and recheck the suspension. |

## Rehearse with synthetic operators

```sh
npm run drills -- --operator simulated-a --simulated --out <private-simulated-a.json>
npm run drills -- --operator simulated-b --simulated --out <private-simulated-b.json>
npm run drills -- --signoff
```

The `pilot-support` scenario starts from a known synthetic release, detects a stale snapshot, suspends questions, halts planning and exports safe diagnostics. The second role validates the report, restores the approved copy, replays a withdrawal, verifies old grants and fences are unusable and repeats a cited smoke question in the isolated verification fixture. It records time to detect, halt, restore and verify. One record added after the backup is absent after recovery, and withdrawn evidence stays out. The original question configuration stays suspended. Both roles are simulated in a process. A simulated run or an automated CI run cannot count toward independent operator signoff.

## Remaining operator checklist

- [ ] **Service owner** records the cohort, release candidate, approved private queue and response windows. Set recovery targets for detect, halt, restore, verification and maximum loss. Keep the pilot disabled until the written decision exists.
- [ ] **Primary operator** records the clean commit, manifest digest, environment and complete drill result. A state backup and a current revocation list need separate retention and review.
- [ ] **Independent second operator** uses a fresh checkout of that same commit and repeats the complete guide. Compare both manifests, results and measured loss. Confirm both roles are real, distinct people. [Independent verification](verification.md)
- [ ] **Rights and budget owners** confirm scope, replay withdrawals, reconcile any unknown spend or effects and verify that no old grants, approvals or leases can resume.
- [ ] **Evidence reviewer** compares the allowed smoke answer and its citations against the approved release. Confirm affected customers would receive output only after the permission recheck and approved review. Keep real customer data outside these rehearsal records.
- [ ] **Service owner and authorized approver** record a manual release decision tied to the verified state and current authority. No support command lifts the planner halt, re-enables questions or resumes external services. An approved operator re-enables the intended private question configuration only after the release decision.

## Operational implementation register

| Work package | Current evidence and release state |
| --- | --- |
| Local install, doctor and read-only state inspection | Candidate checks cover runtime and workspace availability and exercise the status CLI against missing, corrupt and older state. Independent review is pending. [#276](https://github.com/AxalNetwork/model/issues/276) · [#92](https://github.com/AxalNetwork/model/issues/92) |
| Verified backup, current-state upgrade and restore | Disposable tests cover stale and corrupted copies, interruption, withdrawal, restore and retention. Independent recovery signoff remains unverified. [#25](https://github.com/AxalNetwork/model/issues/25) · [#277](https://github.com/AxalNetwork/model/issues/277) |
| Source onboarding, rights, indices and evidence retention | Existing recovery drills exercise revoked sources and stale or damaged indexes. Current rights and production rebuild remain decisions for the source and index owners. [Recovery](recovery.md) |
| Pilot support and safe diagnostics | Offline simulated. Owner targets and an independent counterpart remain outstanding. [#285](https://github.com/AxalNetwork/model/issues/285) |
| Model admission, external notification, hosted escalation and commercial release | Deferred to the respective owners and independently approved scope. Local recovery can proceed when remote notifications are unavailable. [Decision register](decisions.md) · [#271](https://github.com/AxalNetwork/model/issues/271) |
