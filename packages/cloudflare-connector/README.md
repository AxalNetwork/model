# Cloudflare connector

Specialist reads, checks and plans for Cloudflare. Nothing here is connected: every result so far comes from a mock.

| Folder | Issue | What it does |
| --- | --- | --- |
| `observations/` | #36 | Reads metrics, builds, deployments and cost through fixed templates. [Documentation](docs/observations.md) |
| `posture/` | #35 | Compares a configuration snapshot with the owner's baseline. [Documentation](docs/posture.md) |
| `operations/` | #34 | Typed plans, previews and supervised runs against a mock. [Documentation](docs/operations.md) |
| `automation/` | #40 | Detects, classifies and proposes. People decide. [Documentation](docs/automation.md) |
| `testing/` | | A synthetic Cloudflare for tests. Do not import it from other code. |

Session 04 owns the transport, the credentials and the tool registry (#32, #33). This package only declares what it
needs from them, in [`observations/port.ts`](observations/port.ts).

All measurements: `node --disable-warning=ExperimentalWarning packages/cloudflare-connector/testing/report.ts`
