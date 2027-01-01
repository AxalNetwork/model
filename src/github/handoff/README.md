# Handoff to the product process (#19)

Turns a tested and independently reviewed change into a packet that a person can decide on. After that
person approves exactly this packet, a separate publisher may create **one draft**. This repository has
only a mock publisher. Nothing here contacts GitHub, and there is no method to merge, mark ready, queue,
push to main, deploy or start a workflow.

## Steps

1. The trusted host uses `desk.rules(issue)` to read the live branch rules. Their digest goes into the packet.
2. `desk.prepare(...)` checks the signed authority before making a product-state read, then rechecks it
   before returning the packet and the draft's text.
3. A person signs a `Decision` of type `publication` on the packet's digest, with the action
   `handoff.publish_mock`. It lasts one day at most.
4. `desk.publish(...)` checks the signed approval before reading product state. It rechecks the approval
   after the read and before the mock publication claim.
5. `stageReport(...)` shows how far the draft is on the product's own path. It only reads.

## What blocks a packet

| Area | Refused when |
| --- | --- |
| Files | The listed files do not give the digest that was tested, reviewed and approved. |
| Evidence | A test or security receipt is missing, listed twice, failed, skipped, older than a day, about another patch, base or candidate tree, or not signed by a runner. Or a named test did not report exactly one pass; the exit code alone counts for nothing. |
| Judge | Nobody set cases for the issue; the base already answers all of them; the change fails one; or a run is about another tree or other cases, or ended in another way. |
| Review | It is not signed or not accepted, is about another patch, or comes from the author's own controller. |
| Product | Main moved or is red; a required check on the base commit is missing, queued, failed, skipped or from another app; the rules changed; the issue is closed or claimed; an open pull request covers it; or the read was partial or over a minute old. |
| Change | It touches workflows, agent rules, code owners, the change log or an existing migration; it names another branch pattern; or its text looks like it holds a secret. |
| Authority | The grant or approval is missing, expired, revoked or for other content. The publisher must be a separate principal. |

While main is red, only a packet with the purpose `main_repair` passes, and only if no repair exists. A repair that this system
handed over earlier counts too, until its pull request is seen closed.

The list of required checks and the need for a merge queue always come from the live rules. If a rule names
no app, `fallbackAppId` must name one, or the check does not count.

## One draft for one issue

The idempotency key is the repository and the issue. Repeating a packet returns the same draft. Another
packet for the same issue is refused. If the publisher gives no clear answer or a usable draft identifier, the packet is held until
`reconcile` has looked for the draft. It is never sent again blindly. A claim in the database names the process that is
sending. While that process is alive, no other process can release the claim.

## Interfaces

- `EvidenceProductReader` is the `ProductReader` over the reader of #10. It reads again for every question. The host
  supplies the head of main, the product claim and the red-main alert, because #10 does not read them. Any gap, or a
  main branch that moves during the read, makes the state incomplete. It has only met a synthetic GitHub.
- `ReceiptEvidence` holds a receipt, what it was about (`subject`) and what came out (`result`). Both are bound by the
  signed receipt, which needs an `Attestation` for the purpose `receipt`. `testRunProblem` from `#shared` decides
  whether the named tests passed.
- A run of the sandbox (#16) names its tests in `expected`. A run without them is no evidence here.
- A signed replay (#17) is the other kind of evidence. `ReplayBook.ask` gives the challenge and keeps the case and the
  patch; `HandoffConfig.replays` hands them to `verifyReplay` at every use. A replay that this host did not ask for is
  `REPLAY_UNKNOWN`, however well it is signed, and one that proves nothing is `REPLAY_REFUSED` with the reasons.
- A replay is fresh for an hour and its challenge for two. The person who approves has to decide within that time, or the
  replay runs again. A restart also forgets every challenge.
- `HandoffConfig.judge` names the inventory and its cases for an issue. The packet needs two runs of `node.judge` (#16): one on
  the base with at least one wrong answer, and one on the change with every answer right. Signed tests and replays stay
  necessary, but they run beside the code, so they are not enough. **A change that no JSON case can tell apart from its base
  cannot be handed over.**
- `HandoffConfig.securityTests` lists the files that count as security tests and the names that must pass in each. A
  run is security evidence only if it ran nothing else and the change left them alone. Labels of the sender are ignored.
- `review` is the shared `Review` contract, signed for the purpose `review` (#18).

## Limitations

- **A named pass is only as honest as the test process.** Hostile code that runs in the same process as its test can change
  what the test sees. The outside judge cannot be deceived that way, but it covers only its own cases. Tests that the author
  cannot change, and a reviewer who reads them, stay necessary. The draft says so.
- The checks of the product run only after a real draft exists. Before that, the packet has our own test
  runs and the state of the base commit. `stageReport` covers the time after it.
- Main can still move between the last read and the creation of a draft. The product's own rules catch that.
- A strict base check means that a packet is refused as soon as main moves. On a busy repository the change
  must then be tested and reviewed again. That is safe, and it can be slow.
- Main often has queued checks. The packet waits for them.
- A real draft would start product workflows. That needs a separate decision, a separate credential and a
  separate implementation of `DraftPort`.
- Publishers that share a database must run on one machine and see each other's processes. A publisher in another
  container looks dead, and its claim could then be released too early.
