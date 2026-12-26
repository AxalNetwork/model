# 0005: Policy versions and autonomy

**Status:** proposed. **Issues:** #4, #30, #33.

## Context

The Cloudflare connector added two read capabilities and one decision to `policy-2026.12.0` without a new version. The
autonomy register needs two more decisions. If they simply joined the main policy, nobody could tell from a grant or a
receipt whether work without a person was allowed when it was given.

## Decision

1. The policy with the Cloudflare reads is `policy-2026.12.1`. Grants and approvals of the version before stop working.
2. `fixtures/policy/v1/versions.json` pins the digest of each version. A changed document with an old version fails a test.
3. Autonomy has its own document, `security/autonomy.v1.json`. Its schema accepts only `"execution": false`.
4. An approval names one binding: action, resource, environment, subject digest, agent, task, commit, number of uses and
   time. The policy limits all of them. Today the only environment is `synthetic`.
5. Revoking the decision, its signer, the agent, the task or the project shows at the next check. Any principal may stop
   the project.

## Consequences

Nothing becomes allowed that was refused before. The register (#30) has to call `autonomyProblems` before each effect.
Switching autonomy on needs a new schema version, a review by somebody other than the author, and a decision of the
repository owner. A test, an issue or a merge cannot do it.
