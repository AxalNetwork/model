# Authorization contract, version 1

Nothing in the engineering system may act without a yes from this module at the moment of use. It
applies to every session. The policy is data in [policy.v1.json](policy.v1.json), the record formats
are in [contracts/](contracts/).

## Use it

```ts
import { requestId, type AuthorizationRequest } from '../../security/index.ts';

const verdict = engine.authorize({ request, proof }); // decides, records, reserves the budget
if (!verdict.allowed) return refuse(verdict.code);    // nothing has happened yet
doTheWork();                                          // same turn, no await in between
engine.budget.settle(verdict.budgetKey, billedMicros);  // only when budgetKey is not null
```

After any wait, before each later step and on resume, ask again:

```ts
const code = engine.recheck(verdict.receipt.entry.digest); // null means that it still holds
```

Rules for every caller:

1. Build the request yourself from the task. Never copy a field from model output, a tool result or repository text.
2. A request id works once. A new use needs a new request.
3. A verdict, a receipt or a grant is evidence, not a token. Holding one allows nothing.
4. The harness signs requests. A model never sees a key, and no key belongs in a prompt, a log or a tool argument.

## Who and what

| Term | Meaning |
| --- | --- |
| Principal | A person, agent, tool or system in the operator's directory, with roles and public keys. A model or provider name is not an identity |
| Capability | One named thing that can be done. A name that is not in the policy is denied |
| Grant | Which capabilities one principal has, on which exact resources, for one task, repository and commit, until when and how often |
| Decision | A person's signed approval of one exact grant or one exact subject |
| Attestation | An Ed25519 signature over one digest for one purpose in one project |

The planes are separate, and no capability crosses them:

| Plane | Who acts | Limit |
| --- | --- | --- |
| Customer-facing venture agents | StudioOS only | Outside. No engineering principal, credential, grant or cache exists there, and none of theirs here |
| Engineering agents | Coordinator, reader, writer | Act only through a grant |
| Research data | Reader | Restricted class. Rights are decided by S02 |
| Repository intelligence | Any engineering role | Read only |
| Model execution | Any engineering role | Local models only. Hosted models are forbidden in this version |
| Sandboxed execution | Writer, tester, reviewer | Needs the current write lease |
| Independent review | Reviewer | Never the writer. Only this plane reads sealed evaluations |
| Human decision and publication | A person decides, a system principal publishes to a mock | No capability reaches StudioOS or production |

## Order of checks

The first failure wins, and an unexpected error is a denial.

1. The request is well formed, for this project, signed by its principal, less than a minute old and
   not used before.
2. The policy version is current. The principal is known, active and not revoked.
3. The capability exists, is not forbidden, and suits the principal's type and role.
4. The owner of the resource classifies the data. The requester's own label must agree.
5. The grant is stored, signed by a person who may approve, unchanged, unexpired and not revoked. It
   matches the principal, repository, task and commit, and covers the capability and resource.
6. An exact approval, if the policy asks for one, covers this subject digest now.
7. The fence is current, if the policy asks for one.
8. The grant has uses left.
9. The ledger reserves the cost.

[`types.ts`](types.ts) lists every denial code. A path grant with a trailing slash covers its subtree.
Everything else matches exactly.

What these rules defend against, and what they do not, is in [THREAT-MODEL.md](THREAT-MODEL.md).

## Revocation

`engine.revoke(revocation, attestation)` takes effect at the next check and cannot be undone. New work
needs new authority.

| Target | Effect | Who can |
| --- | --- | --- |
| grant, decision, tool, connection | That one thing ends | A person who may approve |
| principal | It can do nothing, and everything it approved ends | The same, or the principal itself |
| key | Every signature it ever made is void, because a thief can backdate | The same, or its owner |
| task | All authority for the task up to now ends | A person who may approve |
| project | All authority up to now ends. This is the emergency stop | **Any registered principal** |

Recheck at each of these moments: a read, a tool call, a resume, a publication and the admission of a
lesson. A long run must recheck while it runs. `revocationEpoch()` rises with every revocation, so use
it as part of any cache key.

## What each session plugs in

| Session | Provides | Takes |
| --- | --- | --- |
| S01 | `FencePort` (wrap `PlannerEngine.writeRefusal`) | `engine.plannerAuthority()` as the planner's `Authority`. A decision is authentic only when `admitDecision` has seen its signature and its content is identical |
| S02 | `classify` for `research` resources | `register.search`, `revision.read` |
| S03 | `classify` for `path`, `graph` and `snapshot` resources | `source.read`, `graph.query`, `github.read`, `ci.read` |
| S05 | Signed reviews and test receipts | `evaluation.read`, `review.record`, `engine.signatureRefusal` |
| S06 | `BudgetPort`, the same shape as the planner's | `inference.local` |

Until an owner delivers its port, use [`testing.ts`](testing.ts): `new World()` gives you an engine with
synthetic people, keys, a ledger and a fence. [The vectors](../fixtures/policy/v1/vectors.json) state the
expected answer for each case.

## Changing the policy

A new capability, a wider role or a new data class needs a new policy version and a review by somebody
other than its author. Every grant and approval under the old version then stops working.
[versions.json](../fixtures/policy/v1/versions.json) pins the digest of each version, so a test fails when a document
changes and its version does not.

| Version | Change |
| --- | --- |
| `policy-2026.12.0` | First version |
| `policy-2026.12.1` | Adds the reads `cloudflare.read` and `cloudflare.schema.read` with its exact approval (#33), and forbids every capability that begins with `autonomy.` |
| `policy-2026.12.2` | Adds the read `cloudflare.posture.read`, for tools of the host only (#33) |

## Work without a person

It is off. [autonomy.v1.json](autonomy.v1.json) is a contract of its own (#30), and its schema only accepts
`"execution": false`. `autonomyProblems` lists every reason why one use may not happen: another action, resource,
environment, subject, agent, commit or time than the approved binding, too long or too many uses, a withdrawn approval,
signer or agent, or a stopped project. While execution is off the list is never empty. The register in `src/autonomy/`
does not call it yet. Until it does, it stays off because the main policy has no `autonomy.activate` or `autonomy.run`
decision. Switching it on needs a new schema version, an independent review and a decision of the repository owner.
