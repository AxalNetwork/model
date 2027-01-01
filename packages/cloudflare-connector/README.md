# Cloudflare connector

Typed, read-only access to the Cloudflare configuration of one project. Application code, MCP clients and
local models use the same operations with the same checks. Trusted host code can also read security settings,
which never reach a client.

**Status:** works offline against a mock with two accounts. It has not been run against a real Cloudflare
account, and nobody has reviewed it independently.

Try it from the root of the repository. Use Node 22.24.0 or 24.24.0 and Python 3. Prepare the locked npm cache
before the offline demonstration. It needs no Cloudflare account or credential:

```bash
npm ci --offline --ignore-scripts
python3 packages/cloudflare-connector/examples/stdio_client.py
```

If the cache is incomplete, prepare the dependencies from the repository lock before continuing. For the
operator and scope exercises, see [Rehearsal](docs/two-operators.md#scripted-walkthrough).

| Read | For |
| --- | --- |
| [Architecture](docs/architecture.md) | decisions, use in code, extensions |
| [Operator guide](docs/operator-guide.md) | set up a host, budgets, crashes, qualification, upgrades |
| [Security](docs/security.md) | who may read what, credentials, refusals |
| [Operations](docs/operations.md) | every operation with endpoint, permission, paging and plan |
| [Qualification matrix](docs/qualification-matrix.md) | what each of the 56 operations still needs before a live test |
| [Approval packet](docs/approval-packet.md) | what the owner decides before a live read, and the batches |
| [Programme](docs/programme.md) | the exact plan of the live read of each operation |
| [Runbook](docs/runbook.md) | rehearse offline, do a live read, check its evidence, troubleshoot |
| [Checklist](docs/checklist.md) | what a live read must show, for each operation |
| [Integration](docs/integration.md) | add it to another project: identities, accounts, clients, upgrades |
| [Package](docs/packaging.md) | build the package, and what a host brings |
| [Inventory](docs/inventory.md) | the graph of resources, gaps and conflicts |
| [Coverage](docs/coverage.md) | which products it cannot find, and why |
| [MCP](docs/mcp.md) | set up Claude Code, Codex and local MLX agents |
| [Testing](docs/testing.md) | what is proven, how to repeat it, live qualification |
| [Maintenance](docs/docs.md) | API changes, upgrades, incidents |

## Specialist modules

None of them has a transport or a credential of its own. Observations read through the connector above. Posture reads through
the host reader. Every result comes from a mock.

| Folder | Issue | What it does |
| --- | --- | --- |
| `observations/` | #36 | Metrics, builds, deployments and cost, with explicit unknowns. [Documentation](docs/observations.md) |
| `posture/` | #35 | Compares a configuration snapshot with the owner's baseline. [Documentation](docs/posture.md) |
| `operations/` | #34 | Typed plans, previews and supervised runs against a mock. [Documentation](docs/plans.md) |
| `automation/` | #40 | Detects, classifies and proposes. People decide. [Documentation](docs/automation.md) |
| `rehearsal/` | #67 | Offline exercises for an operator. [Documentation](docs/rehearsal.md) |

All measurements: `node --disable-warning=ExperimentalWarning packages/cloudflare-connector/testing/report.ts`
