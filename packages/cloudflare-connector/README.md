# Cloudflare connector

Typed, read-only access to the Cloudflare configuration of one project. Application code, MCP clients and
local models use the same operations with the same checks. Trusted host code can also read security settings,
which never reach a client.

**Status:** works offline against a mock with two accounts. It has not been run against a real Cloudflare
account, and nobody has reviewed it independently.

Try it from the root of the repository. It needs no account and no credential:

```bash
python3 packages/cloudflare-connector/examples/stdio_client.py
```

| Read | For |
| --- | --- |
| [Architecture](docs/architecture.md) | decisions, use in code, extensions |
| [Security](docs/security.md) | who may read what, credentials, refusals |
| [Operations](docs/operations.md) | every operation with endpoint, permission, paging and plan |
| [Qualification](docs/qualification.md) | what a live read must show, for each operation |
| [Package](docs/packaging.md) | use it in another repository |
| [Inventory](docs/inventory.md) | the graph of resources, gaps and conflicts |
| [MCP](docs/mcp.md) | set up Claude Code, Codex and local MLX agents |
| [Testing](docs/testing.md) | what is proven, how to repeat it, live qualification |
| [Maintenance](docs/docs.md) | API changes, upgrades, incidents |

## Specialist modules

None of them has a transport or a credential of its own. Observations read through the connector above. The posture
collector still needs a port from it. Every result comes from a mock.

| Folder | Issue | What it does |
| --- | --- | --- |
| `observations/` | #36 | Metrics, builds, deployments and cost, with explicit unknowns. [Documentation](docs/observations.md) |
| `posture/` | #35 | Compares a configuration snapshot with the owner's baseline. [Documentation](docs/posture.md) |
| `operations/` | #34 | Typed plans, previews and supervised runs against a mock. [Documentation](docs/plans.md) |
| `automation/` | #40 | Detects, classifies and proposes. People decide. [Documentation](docs/automation.md) |
| `rehearsal/` | #67 | Six offline exercises for an operator. [Documentation](docs/rehearsal.md) |

All measurements: `node --disable-warning=ExperimentalWarning packages/cloudflare-connector/testing/report.ts`
