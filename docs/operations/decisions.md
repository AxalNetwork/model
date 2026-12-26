# Decisions and status

As of 25 December 2026. This page records state. It grants nothing.

## Open, for the owner

| Decision | Now | Blocks |
| --- | --- | --- |
| Recovery targets: time to halt, time to restore, records that may be lost | **Owner decision pending** | Operational signoff |
| Backup interval, 30 day limit, where offline copies are kept | Proposal only | Routine operation |
| Who approves plans, model pins, restores and spending | Unnamed | Any real run |
| Rules on `main` and a licence | None | Safe merging, reuse |

## Permissions that are off

| Kind | Status | Who decides | Evidence it needs |
| --- | --- | --- | --- |
| Spending | None allowed. No budget exists | Budget owner | A `budget` Decision for one task (#12) |
| Data leaving the machine | Off | Programme owner | A Decision for the exact content and destination |
| Hosted models | Off | Programme owner | The sanitized text, provider terms and a price limit (#11) |
| Writes to StudioOS or GitHub | Off | A person, each time | An accepted review and #19 |
| Remote coordination | Off. [Every service is deferred or rejected, except local storage](../cloudflare/README.md) | Programme owner | `coordination.enable` for one exact config (#15) |
| Training | Off | Programme owner | Separate approval, after #24 |

## Who decides during an incident

| Action | Who |
| --- | --- |
| Halt | Anyone |
| Lift a halt | A person with `planner.resume` |
| Restore | The operator, from a snapshot that somebody else approved |
| Revoke a source | Rights owner |
| Delete backups | Rights owner approves, the operator deletes |
| Go back to an older model | The operator. A new model needs its approver |
| Accept lost data | Programme owner |

## Work packages

The historical implementation register is a private document and was not available here, so its entries are
**unverified** and are not repeated. Somebody with access must compare it with this table. The table covers
the current issues only.

"Unverified" means that work is published and nobody independent has accepted it. Nothing is accepted yet,
and nothing is in `main`. [The integration page](../integration/README.md) lists what each issue still needs.

| Issue | Status | Citation |
| --- | --- | --- |
| #2 Contracts and foundation | Unverified | [PR 42](https://github.com/AxalNetwork/model/pull/42) |
| #3 Research register | Unverified | [PR 41](https://github.com/AxalNetwork/model/pull/41) |
| #4, #13, #16, #19 Identity, tools, sandbox, handoff | Unverified | [PR 47](https://github.com/AxalNetwork/model/pull/47) |
| #5, #17, #18, #23 Evaluation, repair, review, regressions | Unverified | [PR 45](https://github.com/AxalNetwork/model/pull/45) |
| #6, #11, #12, #24 Hardware, gateway, budgets, requalification | Unverified | [PR 44](https://github.com/AxalNetwork/model/pull/44) |
| #7, #8, #10, #20 Mirror, graph, GitHub history, diagnosis | Unverified | [PR 52](https://github.com/AxalNetwork/model/pull/52), [PR 57](https://github.com/AxalNetwork/model/pull/57) |
| #9 Retrieval | Unverified | [PR 55](https://github.com/AxalNetwork/model/pull/55) |
| #21, #22 Memory, parallel research | Unverified | [PR 55](https://github.com/AxalNetwork/model/pull/55) |
| #14 Planner | Unverified | [PR 43](https://github.com/AxalNetwork/model/pull/43) |
| #15 Coordination | Unverified. Remote parts deferred | [PR 46](https://github.com/AxalNetwork/model/pull/46), [decisions](../cloudflare/decisions.md) |
| #25 Operations | Unverified | [PR 49](https://github.com/AxalNetwork/model/pull/49) |
| #26 to #40 | Unverified | No assigned session and no published work found |
