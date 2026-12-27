# 0007 · A judge outside the guest

**State:** proposed, needs an independent reviewer · 27 December 2026 · Issues #16, #17, #19, #26

## Question

What evidence may a handoff rest on, when the code under test may be hostile?

## What we saw

Tests run in the same process as the code they test. A changed module can replace `assert.equal` with an empty function. On
`7cb4aa7` such a module, still wrong, got a signed receipt with one passed test. The signature is honest: it says what the test
runner reported. The report is not.

## Decision

1. Cases with expected answers stay on the host. The guest gets questions only, and the host compares.
2. A handoff needs two such runs: the base gets at least one case wrong, the change gets every case right.
3. Named tests, signed replays and the independent review stay necessary. None replaces another.
4. The packet has version 3.0.0. Packets of version 2.0.0 are refused. This replaces point 5 of [0006](0006-portable-contracts-and-test-evidence.md).
5. Without cases for an issue there is no handoff. The host or a person sets them, never the author of the change.

## Consequences

- Only changes that show in JSON answers can be handed over. For a Worker, a page or a migration, a small program of the host
  asks the question in Node and returns JSON. A real browser and the real Cloudflare runtime are not covered, and neither is Python.
- Somebody has to write the cases, and keep them from whoever writes the change.
- This does not approve the execution of generated code. The isolation needs its own independent review first.

## Rejected

- **A stricter reporter inside the guest.** Whatever runs beside the code can be changed by the code.
- **Hidden tests that are copied into the guest.** They hide the text until they run, and then the code can deceive them.
- **Accepting the risk.** The issues #16 and #26 refuse that.

## Undo

Revert the commit. Packets of version 3.0.0 then stop being valid and have to be prepared again.
