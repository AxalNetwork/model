# 0001: Engineering authority is separate from StudioOS

**Status:** proposed. **Issue:** #2.

## Context

StudioOS runs production venture agents with their own permissions, budgets and data. This project
reads StudioOS code to help engineers. Sharing identity, storage or billing between them would let a
mistake in one reach customers in the other. Agents also tend to treat fluent output as permission.

## Decision

1. This project has its own project scope, actors, storage, budget and policy. It shares no
   credential, database, cache, queue or bill with StudioOS.
2. Authority comes only from a `Decision` made by a human or a deterministic policy. The schema
   refuses an approval from an agent, a tool or the system.
3. An approval names one exact subject digest, a list of actions, a policy version and an expiry.
   Changing the subject invalidates it.
4. A `Task` requests work. An `OperationReceipt` reports work. A `Claim` states something. None of
   them grants anything.
5. The person or agent that asked for an approval cannot give it. An author cannot review their own work.

## Consequences

- Each use checks the decision again. Holding an earlier approval is not enough.
- The schemas check that these records are consistent. They cannot check that `human:x` was that
  person. Issue #4 owns identity, revocation and signing.
