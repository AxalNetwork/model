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

`remediationOf(report)` gives one proposal for each finding, with the owner, the change and how to check it. It is text
for a person and starts nothing.

`collect` needs about 40 read requests. The baseline says which hosts are public, which are protected, what each
Worker may use, and which exceptions a person accepted until when. Keep it with the project, not in this package.

## What it checks

39 controls, defined in [`controls.ts`](../posture/controls.ts) with severity, remediation and validation.

| Area | Examples |
| --- | --- |
| DNS | Unproxied host, hidden origin that another record shows, host nobody knows |
| TLS | No encryption to the origin, unverified origin, old versions, weaker mode in a configuration rule |
| WAF | Managed rules missing or only logging, rules that skip every request, no rate limit |
| Access | Host without an application, everybody allowed, bypass, any service token, long sessions |
| API Shield | No active schema, violations not blocked, unknown endpoints allowed, saved operation that nobody approved |
| Workers | Public `workers.dev` address, credential in plain text, unlisted binding, binding that points elsewhere, production data in another environment |
| Tokens | Write access to everything, more rights than approved, can create tokens, never expires, unused, works from everywhere |
| Events | Many events that were only logged |
| Drift | A section differs from the approved one |

Since Schema Validation 2.0 only detects, an active schema alone blocks nothing. The control asks for a blocking rule.

## Answers

Each control is `passed`, `violated`, `excepted` or `unknown`. A report is `clean` only if all are answered and none is
violated.

- **Unread is unknown.** If pages are missing, a visible problem still counts, but nothing can be called absent.
- **Expressions are evaluated as logic.** A rule for `ssl or not ssl` matches everybody. If a rule depends on a list or
  a plan that was not read, the answer is `unknown`. A list can be empty, so `not ip.src in $list` may match everybody.
- **Verified or speculative.** `standing` is `verified` when Cloudflare's own answer shows the problem. It is
  `speculative` when only a name or a sampled count suggests it. The report counts the two apart, a proposal for a
  speculative one starts with `confirm`, and neither makes a report clean.
- **Provenance.** Each finding has the time, the reads behind it, whether pages were missing, and the digest of the
  baseline. `occurrences` counts repeats in the same place, so two records of one host are one finding.
- **Exceptions** need a person, an open end date, and the exact control and resource. See below.
- **Three controls need a list from the owner:** `api.operations`, `workers.<name>.targets` and `tokens.approved`.
  Without the list the control is `NOT_WANTED`, and the coverage counts it as not asked, never as answered.
- **Coverage** says for each area how many controls were asked and answered, and what was not read.
- **Evidence** of a finding has the digest of the section it was read from.
- **Findings carry no raw values.** They name a section, a field and a fixed description. Hostnames appear as the
  baseline's alias, tokens and rules as a derived reference.

| Refusal | When |
| --- | --- |
| `BASELINE_NOT_APPROVED` | No person approved the baseline |
| `SCOPE_DENIED`, `SCOPE_REVOKED` | As for observations |

## Exceptions and false positives

```ts
{ control: 'worker.secret_in_plain_text', resource: 'site', field: 'variable DEMO_SECRET', evidence: finding.evidence.digest,
  verdict: 'false_positive', reason: 'a public test value', approvedBy: 'human:owner', expiresAt: '2027-03-01T00:00:00.000Z' }
```

- Name the `field`. Without it an exception covers the whole Worker, also a real secret that appears later.
- `evidence` ends the exception as soon as the section changes.
- `false_positive` needs both, and is refused for a verified finding. That one is an `accepted_risk` or a problem.
- `idleExceptions` lists every exception that did nothing: `EXPIRED`, `NOT_A_PERSON`, `CONTROL_UNKNOWN`, `INCOMPLETE`,
  `EVIDENCE_CHANGED`, `NOT_SPECULATIVE`, `NOTHING_TO_EXCEPT` or `NOT_ANSWERED`. It names the place in the baseline,
  because the resource can be private. Remove or renew them.

## From reports to issues

`assessPosture(reports, { clock })` takes one or more reports of one zone and gives a list for people. Each issue has its
severity, state, confidence, resource, evidence, the time until which it holds, and a safe next step.

| State | When | Next step |
| --- | --- | --- |
| `verified` | The newest reading shows it. Confidence is `medium` if an earlier fresh one did not | `plan` |
| `suspected` | Only a name or a sampled count suggests it | `confirm` |
| `conflicting` | An earlier fresh reading shows it and the newest does not, or could not look | `compare_readings` |
| `stale` | Every reading that shows it is older than an hour (`maxAgeMs`) | `read_again` |
| `unknown` | The control was not answered. It has no resource and is no good news | `read_again` or `get_access` |

- **A problem does not disappear** because one of two readings missed it. Give `changedAt` for a change that you know
  about. Then readings from before it are history.
- **An exception that ended after the read** no longer covers anything: `EXCEPTION_ENDED_AFTER_THE_READ`. `accepted` lists
  the others, and says `soon` in the last 14 days.
- Reports of two zones (`REPORTS_NOT_COMPARABLE`) or made with two baselines (`BASELINE_CHANGED`) are refused. Each report
  has a reference of the zone and the digest of its baseline. A report from before these fields is refused too.
- When the acceptance is over and nobody could look since, the problem stays open as `unknown`, with its resource.
- `clean` needs a fresh report without any issue. A zone that was clean two hours ago is `unknown`. `notAsked` lists the
  controls that the baseline does not ask for, so a baseline that asks for less does not pass unnoticed.
- `execution` is always `disabled`.

Each issue lists in `action.reads` the read-only operations that answer it again. The next step is never a change.

## The same zone, read again

`compareScans(before, after)` says what became of each finding between two reports of one zone:

| Change | It means | Next |
| --- | --- | --- |
| `new` | It was looked for before and was not there | `plan` |
| `first_seen` | Nobody could look before, so its age is not known | `plan` |
| `persists` | It is still there | `plan` |
| `gone` | It was looked for and not found | `prove_the_fix` with `remediationProof` |
| `risk_accepted` | A person accepted it. It is still there | `none` |
| `acceptance_ended` | The acceptance is over, and it counts again | `plan` |
| `not_answered` | Nobody could look this time | `read_again` |
| `asked_by_baseline` | The configuration is the same, and the new baseline asks for more | `plan` |
| `hidden_by_baseline` | The configuration is the same, and the new baseline no longer asks | `ask_the_owner` |
| `not_comparable` | The baseline and the configuration both changed, or a section is unread | `read_again` |

`acceptances` says the same for each problem that was accepted before: `accepted`, `open`, `gone`, `not_answered` or
`not_comparable`. An exception that ended is no proof that the problem is gone.

A finding that is only a hint has `read_again` instead of `plan`. No change is called fixed here.

Time alone can change an answer without a change in Cloudflare: a token becomes too long unused, or an exception ends.
Then `changed` is empty.

A report holds a digest of each section that was read completely, in `sections`. The order of Cloudflare's lists does
not count, except for the rules inside one ruleset. A digest of `rulesets` that an owner approved before this version can
differ once, so approve it again. The same holds for lists inside a rule. A report without `sections` is refused.

## Is it fixed?

`remediationProof(before, after, { finding, changedAt, clock })` answers `fixed`, `still_there` or `unproven`.

| Reason for `unproven` | Meaning |
| --- | --- |
| `NO_LATER_REPORT`, `READ_BEFORE_CHANGE`, `EVIDENCE_TOO_OLD` | No fresh report from after the change |
| `CONTROL_NOT_ANSWERED` | The control or a part of its section was not read |
| `BASELINE_CHANGED` | A weaker baseline hides a problem and changes nothing in Cloudflare |
| `ONLY_ACCEPTED` | An exception covers it now |
| `OTHER_ZONE`, `FIRST_REPORT_AFTER_CHANGE` | The reports do not fit together |

One of two places can be `fixed` while the other one is `still_there`.

## Only for the host

`openHostPosture` is what other code gets. It keeps the raw configuration inside and returns the report only.
`readHostCapture` reads it with the host-only reads of the connector, which no client or model can see:

```ts
const read = () => readHostCapture(createHostReader(options), profile, { target: 'main', zone: 'example.com', clock, isCurrent });
const report = await openHostPosture({ read, baseline, clock }).check(caller);
```

Rules of the account, Access, tokens and the DNS settings need `accountWide` in the profile. Without it those controls
are `unknown`. A shortened answer is `unknown` too.

| Refusal | When |
| --- | --- |
| `HOST_ONLY` | A model or an agent asks. Nothing is read |
| `CAPABILITY_MISSING` | The session has no `cloudflare.posture.read` |
| `EVIDENCE_UNREADABLE`, `EVIDENCE_STALE` | The read failed, or it is older than an hour |
| `FINDING_NOT_SANITIZED` | A private value would appear in the report, for example a hostname used as its own alias |

A check changes nothing, so recovery is to read again. Fixing a finding is a separate plan (#34).

## Accuracy

Three model sessions each wrote a labelled set from the control definitions. They did not see the checks or each
other's cases. Each set was committed before its first score.

| Set | Cases, controls | Recall | Precision | Critical found | False alarms in known-good | Saved output |
| --- | --- | --- | --- | --- | --- | --- |
| `blind-1`, first run | 182, 115 | 97.2% | 98.1% | 85 of 88 | 1.7% | [first run](../posture/cases/blind-1-first-run.txt) |
| `blind-2`, first run | 174, 115 | 99.0% | 99.0% | 83 of 85 | 0.9% | [first run](../posture/cases/blind-2-first-run.txt) |
| `blind-3`, first run | 128, 90 | 98.0% | 98.7% | 60 of 62 | 2.2% | [first run](../posture/cases/blind-3-first-run.txt) |
| All, after the fixes | 484, 320 | 99.8% | 100% | 235 of 235 | 0% | `posture/test/blind.test.ts` |

The issue asks for at least 95% recall, at most 5% false alarms, and every critical violation. **On unseen cases the
last one was not met**: each of the three first runs missed two or three. The numbers after the fixes come from cases that are now known, so
they are a regression test and not a measurement.

One label is disputed and still counts as a miss: `events-04` multiplies an event count by its sample interval. In
Cloudflare's documentation the count is already scaled.

The check itself takes well under a millisecond for a snapshot of this size.

The three sets, their labels and their first outputs are frozen by digest in
[`first-runs.test.ts`](../posture/test/first-runs.test.ts). It also replays every mistake of the first runs, among them
the critical ones. `blind-2`: a skip rule for "secure or insecure" connections, and a password in a connection string under
a harmless name. `blind-3`: a second Access application for the same host, and a password inside a JSON setting.

An independent grade needs new cases from other people: see [posture-qualification.md](posture-qualification.md).

## Not covered

- No real zone, and no independent human labels. Both gates stay open.
- API tokens of a person. Only account tokens are listed, and only that person can read their own.
- Rules inside custom rulesets, rate limits that are too high, mTLS, bot settings, email records.
- A CNAME that points to a deleted service. That needs a lookup outside the snapshot.
- An Access group is trusted, because its members are not read.
- A name such as `PAYMENT_SECRET` is only a hint, so that finding says `likely`.

### Scope and replay

Host-collected reports carry a digest of the connector project, account, zone and environment. `compareScans`,
`assessPosture` and `remediationProof` require matching scopes. Standalone synthetic captures can be compared with
other standalone synthetic captures. Repeating a report or proof input preserves the evidence digest. Expired
false-positive exceptions go back to an unknown issue for a fresh read. All findings and follow-up steps remain
redacted and read-only.
