# Axal Model

Local-first engineering intelligence for [StudioOS](https://github.com/AxalNetwork/StudioOS), by Axal VC.

The goal is an assistant that explains StudioOS with exact evidence, abstains when evidence is
missing, and proposes changes that someone else reviews. It is an engineering tool. It has no access
to venture agents, customer data, product permissions, billing or production.

**Status:** foundation only. Nothing here is qualified at any intelligence level, and no model is
trained or served. The programme and its gates are in [issue #1](https://github.com/AxalNetwork/model/issues/1).

## Start

You need Node.js 22.24.0 (`.node-version`). Python 3 is optional and only used by local inference adapters.

```bash
npm ci
```

```bash
npm run doctor
```

```bash
npm run check
```

`npm run doctor` checks this machine, and works even when the installation is broken. `npm ci` downloads the locked packages. Everything after it runs offline.

| Command | What it does |
| --- | --- |
| `npm run doctor` | Checks this machine. It also lists [what works now](docs/operations/capabilities.md), all commands, and what an error code means |
| `npm run check` | `validate`, `fixtures`, `typecheck` and `test`, in order |
| `npm run validate` | Compiles the schemas, checks the generated types, scans for credentials and private data |
| `npm run fixtures` | Rebuilds the contract fixtures in memory and compares them with the committed ones |
| `npm run typecheck` | Strict TypeScript, no output |
| `npm test` | All tests, with network access blocked |
| `npm run ops` | Operator commands: status, halt, backup, restore, revoke. See [docs/operations](docs/operations/README.md) |
| `npm run ask` | Answers one question about a pinned commit, offline. See [docs/operations/questions.md](docs/operations/questions.md) |
| `npm run main-policy` | Compares saved evidence about `main` with the rules that it should have |
| `npm run drills` | Rehearses recovery on synthetic data |
| `npm run generate` | Rewrites the generated types and fixtures after a schema change |
| `npm run pack` | Compiles and packs the workspace packages into a folder. It publishes nothing |

There is no build step. Node runs the TypeScript files directly.

## Layout

| Path | Contents |
| --- | --- |
| `contracts/v1/` | JSON Schemas for Task, SourceRef, Claim, Decision, OperationReceipt and Review |
| `src/shared/` | Validation, digests, SQLite, clock, errors and the inference interface |
| `src/<module>/` | One folder per module, each with one owner |
| `python/` | The optional inference worker |
| `docs/decisions/` | Architecture decisions |
| `docs/contracts/` | How to use the contracts |
| `packages/engineering-contracts/` | The part of `#shared` that another repository can install |
| `packages/cloudflare-connector/` | A read-only Cloudflare connector, with mock changes and mock automation |
| `docs/operations/`, `drills/` | Runbook and recovery drills |
| `docs/integration/` | How the modules connect, what blocks them, and what each issue still needs |

[AGENTS.md](AGENTS.md) lists who owns each path. [CONTRIBUTING.md](CONTRIBUTING.md) says how to
propose a change. Read [SECURITY.md](SECURITY.md) before you add any data.

This repository is public and has no licence yet. Choosing one is an owner decision.
