# Security posture (#35)

Compares one snapshot of a Cloudflare zone and its Workers with a baseline that the owner approved. Import from
`packages/cloudflare-connector/posture/index.ts`.

**Status: mock-only.** No real zone has been checked. The checks are written rules without a model. They read
configuration only: nothing is probed, scanned or changed.

## Use

```ts
const capture = await collect({ scope, port, budget, clock }, { zone: 'main-zone', workers: ['site'] });
const report = checkPosture(capture, baseline);
```

`collect` needs about 40 read requests. The baseline says which hosts are public, which are protected, what each
Worker may use, and which exceptions a person accepted until when. Keep it with the project, not in this package.

## What it checks

36 controls, defined in [`controls.ts`](../posture/controls.ts) with severity, remediation and validation.

| Area | Examples |
| --- | --- |
| DNS | Unproxied host, hidden origin that another record shows, host nobody knows |
| TLS | No encryption to the origin, unverified origin, old versions, weaker mode in a configuration rule |
| WAF | Managed rules missing or only logging, rules that skip every request, no rate limit |
| Access | Host without an application, everybody allowed, bypass, any service token, long sessions |
| API Shield | No active schema, violations not blocked, unknown endpoints allowed |
| Workers | Public `workers.dev` address, credential in plain text, unlisted binding, production data in another environment |
| Tokens | Write access to everything, can create tokens, never expires, unused, works from everywhere |
| Events | Many events that were only logged |
| Drift | A section differs from the approved one |

Since Schema Validation 2.0 only detects, an active schema alone blocks nothing. The control asks for a blocking rule.

## Answers

Each control is `passed`, `violated`, `excepted` or `unknown`. A report is `clean` only if all are answered and none is
violated.

- **Unread is unknown.** If pages are missing, a visible problem still counts, but nothing can be called absent.
- **Expressions are evaluated as logic.** A rule for `ssl or not ssl` matches everybody. If a rule depends on a list or
  a plan that was not read, the answer is `unknown`.
- **Exceptions** need a person, an open end date, and the exact control and resource.
- **Findings carry no raw values.** They name a section, a field and a fixed description. Hostnames appear as the
  baseline's alias, tokens and rules as a derived reference.

| Refusal | When |
| --- | --- |
| `BASELINE_NOT_APPROVED` | No person approved the baseline |
| `SCOPE_DENIED`, `SCOPE_REVOKED` | As for observations |

A check changes nothing, so recovery is to read again. Fixing a finding is a separate plan (#34).

## Accuracy

Two model sessions each wrote a labelled set from the control definitions. They did not see the checks or each
other's cases. Each set was committed before its first score.

| Set | Cases, controls | Recall | Precision | Critical found | False alarms in known-good | Saved output |
| --- | --- | --- | --- | --- | --- | --- |
| `blind-1`, first run | 182, 115 | 97.2% | 98.1% | 85 of 88 | 1.7% | [first run](../posture/cases/blind-1-first-run.txt) |
| `blind-2`, first run | 174, 115 | 99.0% | 99.0% | 83 of 85 | 0.9% | [first run](../posture/cases/blind-2-first-run.txt) |
| Both, after the fixes | 356, 230 | 99.8% | 100% | 173 of 173 | 0% | `posture/test/blind.test.ts` |

The issue asks for at least 95% recall, at most 5% false alarms, and every critical violation. **On unseen cases the
last one was not met**: each first run missed a few. The numbers after the fixes come from cases that are now known, so
they are a regression test and not a measurement.

One label is disputed and still counts as a miss: `events-04` multiplies an event count by its sample interval. In
Cloudflare's documentation the count is already scaled.

The check itself takes well under a millisecond for a snapshot of this size.

### For the independent grader (#24, #38)

Same-model sessions are not independent people. To grade without seeing the labels:

```sh
node packages/cloudflare-connector/testing/posture-grade.ts blind-2 --blank   # cases without labels
node packages/cloudflare-connector/testing/posture-grade.ts blind-2           # score against the stored labels
```

## Not covered

- **`collect` does not run over the shared connector yet.** It has to see rule expressions, Access policies and token
  metadata. An operation of the connector is visible to every client, models included, and these must not be. It
  needs reads that only the host can use.
- No real zone, and no independent human labels. Both gates stay open.
- API tokens of a person. Only account tokens are listed, and only that person can read their own.
- Rules inside custom rulesets, rate limits that are too high, mTLS, bot settings, email records.
- A CNAME that points to a deleted service. That needs a lookup outside the snapshot.
- An Access group is trusted, because its members are not read.
- A name such as `PAYMENT_SECRET` is only a hint, so that finding says `likely`.
