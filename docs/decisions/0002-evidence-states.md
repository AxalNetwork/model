# 0002: Evidence states

**Status:** proposed. **Issue:** #2.

## Context

Research proposals, source code, configuration and a running system are different kinds of evidence.
StudioOS shows why this matters: its configuration declares agent queues and Durable Objects while
`AGENT_ENGINE` is `off`. The configuration proves the declaration, not that anything runs.

## Decision

`basis` says what kind of evidence a claim rests on. `evidenceState` says how far it was checked.

| State | Meaning |
| --- | --- |
| `verified` | Someone other than the producer reproduced it |
| `observed` | Read directly from the pinned source |
| `reported` | A source says so and nobody checked |
| `inferred` | Derived by reasoning |
| `conflicting` | Sources disagree |
| `stale` | The source has changed since |
| `revoked` | The right to use the source was withdrawn |
| `unavailable` | Evidence is missing, or the check was skipped |

The schemas enforce these rules:

- `verified`, `observed` and `reported` claims cite at least one supporting source.
- Model inference, tool output and research proposals can never be `verified` or `observed`.
- Every weaker state must say what is uncertain.
- A skipped or unknown operation has the evidence state `unavailable`. It cannot count as a pass.

## Consequences

An answer without support is an abstention, recorded as `unavailable`. To raise a claim from
`reported` to `observed`, cite the primary source and change the basis.
