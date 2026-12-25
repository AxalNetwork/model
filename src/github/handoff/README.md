# Handoff to the product process (#19)

Turns a tested and independently reviewed change into a packet that a person can decide on. After that
person approves exactly this packet, a separate publisher may create **one draft**. This repository has
only a mock publisher. Nothing here contacts GitHub, and there is no method to merge, mark ready, queue,
push to main, deploy or start a workflow.

## Steps

1. `desk.rules(issue)` reads the live branch rules. Their digest goes into the packet.
2. `desk.prepare(...)` is a dry run of every check below. It returns the packet and the draft's text.
3. A person signs a `Decision` of type `publication` on the packet's digest, with the action
   `handoff.publish_mock`. It lasts one day at most.
4. `desk.publish(...)` repeats every check, then the approval, then creates the draft.
5. `stageReport(...)` shows how far the draft is on the product's own path. It only reads.

## What blocks a packet

| Area | Refused when |
| --- | --- |
| Files | The listed files do not give the digest that was tested, reviewed and approved. |
| Evidence | A test or security receipt is missing, listed twice, failed, skipped, older than a day, about another patch, or not signed by a runner. |
| Review | It is not signed or not accepted, is about another patch, or comes from the author's own controller. |
| Product | Main moved or is red; a required check on the base commit is missing, queued, failed, skipped or from another app; the rules changed; the issue is closed or claimed; an open pull request covers it; or the read was partial or over a minute old. |
| Change | It touches workflows, agent rules, code owners, the change log or an existing migration; it names another branch pattern; or its text looks like it holds a secret. |
| Authority | The grant or approval is missing, expired, revoked or for other content. The publisher must be a separate principal. |

While main is red, only a packet with the purpose `main_repair` passes, and only if no repair exists.

The list of required checks and the need for a merge queue always come from the live rules. If a rule names
no app, `fallbackAppId` must name one, or the check does not count.

## One draft for one issue

The idempotency key is the repository and the issue. Repeating a packet returns the same draft. Another
packet for the same issue is refused. If the publisher gives no clear answer, the packet is held until
`reconcile` has looked for the draft. It is never sent again blindly.

## Interfaces

- `ProductReader` takes the records of #10 as they are. Its adapter must also fill in the product claim and
  the red-main alert. That adapter does not exist yet.
- `ReceiptEvidence` takes receipts of the sandbox (#16) and of the trial runner (#17). Both must be signed
  with an `Attestation` for the purpose `receipt`. The trial runner signs in its own format today.
- `HandoffConfig.securityTests` lists the exact files that count as security tests. A run is security evidence
  only if it ran nothing else and the change left them alone. Labels of the sender are ignored.
- The patch digest must be that of the sandbox's `PatchManifest`. The trial runner must use the same digest.
- `review` is the shared `Review` contract, signed for the purpose `review` (#18).

## Limitations

- **A passing receipt does not prove that the tests ran.** The code under test chooses its own exit code, so
  `process.exit(0)` passes. The draft says so, and the reviewer must read the tests. The trial runner (#17)
  expects named tests and refuses this case.
- The checks of the product run only after a real draft exists. Before that, the packet has our own test
  runs and the state of the base commit. `stageReport` covers the time after it.
- Main can still move between the last read and the creation of a draft. The product's own rules catch that.
- A strict base check means that a packet is refused as soon as main moves. On a busy repository the change
  must then be tested and reviewed again. That is safe, and it can be slow.
- Main often has queued checks. The packet waits for them.
- A real draft would start product workflows. That needs a separate decision, a separate credential and a
  separate implementation of `DraftPort`.
- Run one publisher process for each database.
