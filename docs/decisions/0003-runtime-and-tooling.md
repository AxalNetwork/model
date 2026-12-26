# 0003: Runtime and tooling

**Status:** proposed. **Issue:** #2.

## Decision

| Choice | Reason |
| --- | --- |
| Node.js 22.24.0 pinned, 24 also tested in CI | StudioOS CI uses Node 22 |
| TypeScript 6.0.3, run directly by Node | No build step. The 6.x package also still has the JavaScript compiler API, which code indexing (#8) can use. The npm `latest` tag is now 7.x |
| `node:sqlite` | No native module to compile or download |
| Ajv 8.20.0 | JSON Schema 2020-12. It is the only runtime dependency besides TypeScript |
| `node:test` | No test framework |
| npm with exact versions and install scripts off | Reproducible installs, less supply-chain risk |
| Python in a separate optional process | MLX needs Python. The core must work without it |

## Consequences

- Node 22 leaves maintenance in April 2027. Move the pin to 24 before then. CI already runs the suite on it.
- Node 22 marks `node:sqlite` as experimental. `src/shared/sqlite.ts` is the only file that imports
  it for product code, so replacing it stays a local change.
- The Python worker protocol is tested with a synthetic backend. No MLX backend is included or tested.
  Issue #11 owns that.
