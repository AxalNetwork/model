# Independent review

Checks a change without trusting its author (#18). Import from `src/review/index.ts`.

```ts
const result = await reviewChange(packet, { reviewer, directory, backend, policy, hidden, currentBase, ... });
const now = standing([result.review], situation); // ask again at every use
```

## What happens

1. The reviewer must be another principal in another session, active, with the review role. Otherwise there is no review.
2. The author's receipt must be signed by a known runner and be about this exact change, base and oracle.
3. The base must still be current.
4. Scope, tests, dependencies, migrations and security patterns are checked again from the text.
5. The change is replayed in the reviewer's own backend, then run against hidden tests. If it repeats the name
   or two longer lines of a hidden test, it is rejected as `HIDDEN_TESTS_LEAKED`.

If the text already fails, the change is never run.

## Verdicts

| Verdict | When | Contract verdict |
| --- | --- | --- |
| `accept` | Every check passed. Nothing was missing | `accepted` |
| `reject` | A high or critical finding | `rejected` |
| `insufficient_evidence` | A check could not run, the toolchain differs, or a person must look | `abstained` |

A review ends after 24 hours, or as soon as the task, its visible tests or limits, the change, base, toolchain, policy, authorization or hidden
tests differ. A rejection stays visible after it expires, and a second accept does not outvote it.

## Session review and formal approval

`standing` returns two separate fields. `sessionReview` means that a fresh session under the same controller
replayed the change. `formalApproval` means that a principal with another controller did. Two samples of one
model, or two sessions of one account, are only the first.

## Handoff

`handoffReview` gives the contract record for a handoff. It refuses without a current acceptance by another controller, without
a signed replay of the same patch, and without a judgement by the out-of-process judge of `src/runner` (`JUDGE_MISSING`,
`JUDGE_REFUSED`). The replay alone is not enough, because its tests run in the process of the change.

## Hidden tests

The packet holds only a salted commitment. The reviewer loads the tests, and a suite that does not match is
rejected. Findings say how many hidden tests failed, never which. The author's explanation also travels as a
digest and opens only against a signed verdict.

## Limits

- A hidden test that was leaked and then written in other words is not found.
- Security patterns are heuristics. They miss defects and can raise false alarms.
- Signatures show which key signed. Who holds the key is Session 04's directory (#4).
- `ReviewPrincipal` has the same shape as the fields Session 04 publishes in #47. The two are not wired together yet.
