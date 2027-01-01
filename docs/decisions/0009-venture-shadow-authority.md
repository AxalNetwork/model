# 0009: Separate venture authority for synthetic drafts

**Status:** proposed for offline review. **Refs:** #308, #4, #307.

## Authority and isolation

StudioOS owns product identity, consent, entitlement and capacity. This boundary uses only a
synthetic host and an injected scripted adapter. The engineering authorization engine continues
to own repository actions and engineering receipts. An engineering principal, signer, approval,
tool, provider or grant never grants venture access. A venture receipt cannot authorize engineering
work. No module-level gateway, profile, connector, CLI, queue or serving registration is added.

The host binds a single authenticated synthetic caller outside the request JSON. It resolves a
current entitlement by tenant and project for that caller. Actor, role and entitlement identifiers
in the request are claims to match against the host response. The host must refuse when membership,
licence, share, engagement, assignment, suspension or revocation is unknown. A missing or unreadable
source denies. Neither a prompt, evidence text nor adapter output carries authority. Synthetic
identifiers and markers help keep fixtures distinct, but do not prove the provenance of real data.

Share no credential, identity directory, store, cache, retrieval index, tool registry, logs or
billing account with engineering. The rehearsal has no persistence or network. A future host
must enforce isolation for each store and lookup independently. The scope digest binds the
trusted stable grant, exact evidence selection, cutoff, tool and budget. It is an audit identifier,
with no signature or authority.

## Version 1 matrix

Every role–purpose combination outside this table is denied. Each permitted combination still
needs the exact current tenant, project, caller and one explicit entitlement as described below.

| Venture role | Sole purpose | Required host fact | Only evidence kind | Result |
| --- | --- | --- | --- | --- |
| Founder | `founder-draft` | Current project membership | `project-brief` | Founder outline selection |
| Investor | `investment-draft` | Explicit share for the founder's project | `shared-brief` | Investment research draft selection |
| Advisor | `advisory-draft` | Current engagement for that project | `engagement-note` | Advisory draft selection |
| Operating partner | `operations-draft` | Project assignment for the caller's current company | `delivery-brief` | Operating draft selection |
| Administrator | `sensitive-review-draft` | Explicit review assignment for that project | `review-excerpt` | Review draft selection |

An investor's general licence does not imply a share. Advisor membership and engagement are
distinct host checks. An operating partner's own current company and assigned company must match.
Administrator status gives no cross-tenant read, impersonation, or policy-override right. The only
tool in the request contract is host-side, read-only `evidence.read`. The adapter has no callable
tools. All writes, publication, billing, payments, commitments, cross-role reads and permission
changes are outside this contract. The draft is a selection of validated evidence references.
There is no arbitrary generated prose or action envelope in the response.

## Contract and lifecycle

`security/venture/v1.schema.json` defines the closed JSON fields and versions. Use
`isRequest` and `isResult` at a wire boundary. Times are integer UTC epoch milliseconds.
`asOf` is the latest time an artifact may have become available. It must fall within the current grant's effective period. Every evidence reference is
matched against the entitlement's manifest and the returned artifact's tenant, project, kind,
identifier and revision. The host must advance the revision or remove a manifest entry when
evidence changes or loses permission. New versions require explicit schema and policy changes.

1. Refuse an unknown version, invalid request, cancelled signal, stale host observation, changed
   or expired grant, unsupported purpose, over-budget request, or unlisted evidence. Reserve the
   request ID once under the authentic caller and scope before any evidence read.
2. Recheck the stable grant before each read and before invoking the adapter. Every pre-inference
   denial uses zero adapter calls. Observations must be at most 30 seconds old. A newer
   observation of the same grant may pass, but a change in its manifest, revision, company,
   role, expiry or budget cannot pass.
3. Give the adapter bounded untrusted prompt and evidence values, a token and duration budget,
   and an optional host cancellation signal. Accept only the expected draft kind and a subset
   of the admitted evidence IDs. Recheck the grant and cancellation before release. If a
   permission changes during inference, an already-started call cannot be undone. Its output
   is discarded and the caller receives the same generic denial used at admission.
4. A denial contains a version, outcome and generic code. It omits record existence, names,
   counts, foreign IDs and internal exceptions. The replay set keeps up to 2,048 admitted IDs
   for the life of the instance. At capacity it fails closed. It has no durable or shared
   idempotency guarantee.

The scripted adapter is trusted code. It is responsible for respecting the resource budget and
cancellation while it runs. The boundary rechecks the elapsed budget and reported token use
before release. Snapshot checks are not an atomic transaction with an external provider.
Blocking untrusted adapters, terminating a non-cooperative provider, and serializing revocation
with release require a separately approved serving architecture.

The mock StudioOS handoff adds the Worker's consent, qualification and admission receipts around this port. Its preparation callback is held by the trusted host and receives a fresh grant check. The scripted adapter receives evidence and its cancellation signal. [StudioOS shadow handoff](../integration/studioos-venture-shadow.md)

## Threats and recovery

| Failure | Detection or control | Containment and owner |
| --- | --- | --- |
| Forged role, engineering credential or confused deputy | Closed venture domain and live host match | Deny before reading evidence. S01 reviews the host binding. |
| Cross-tenant or stale evidence, cache mix-up | Exact tenant, project, grant revision and evidence manifest check | Discard the result and isolate the connector or cache. S01 and product data owner review. |
| Prompt injection or fabricated references | No adapter tools. Strict projected draft shape and allowlisted IDs | Suppress the result. S06 reviews the adapter interface. |
| Revocation, expired decision, withdrawal during generation | Snapshot rechecks at admission, each read, invocation and release | Stop future reads and calls. Suppress any in-flight result. S01 and product authority owner review. |
| Replay, resource exhaustion or unexpected host failure | Instance-scoped replay set, time and token caps, generic refusal on failure | Keep the serving gate disabled. S01 owns containment. |

For a rollback, remove the shadow module and its fixtures. No migration or product state must be
rolled back. The four disabled inference routes remain `null`. Turning on a real route requires
an owner decision, explicit product-side rights and qualified independent review. This rehearsal
does not satisfy that decision, the commercial gate, or any progression through #104, #271 or #272.

## Read-only references and the engineering handoff

The model implementation started from `88cbae279e3ac43690727268ca5e8d7736829be8`. #308's request and
licence examples remain product-owned. In StudioOS the read-only comparison was
`9edbf2311340364da0ff9fbcd40169c7ba75a5d6`. Relative to the issue pins, `aiAdmission.ts`,
`advisorAccess.ts`, `agentTools.ts`, `oauth.ts`, `AGENTS.md` and `CLAUDE.md` matched by blob.
`agents/engine.ts` and `agents/loop.ts` changed. The current engine has a separate read-only
admission check. Scope and sponsor checks stay product-side. The shadow port assumes no product
implementation detail or delegation across the two identity domains.

#4's engineering boundary is already on main, including #110 (revocation on restore) and
#168 (halt, revocation and expiry ordering). Its policy vectors, threat controls and drills remain
the engineering evidence. The new domain adds a regression that rejects the venture request under
the engineering schema and rejects engineering authority under the venture schema. No engineering
policy rule is reopened. The independent verdict requested in #4 remains open.
