# Independent verification

One person cannot sign off their own system. Signoff needs two run records from two operators, for the same
manifest and the same commit, plus targets that the owner approved.

| Requirement | Status |
| --- | --- |
| Historical author run | [`drills/records/`](../../drills/records/) covers an earlier manifest. Repeat it with the current one. |
| Second run, by somebody else | **Missing** |
| Recovery targets | **Owner decision pending** |

## Repeat the drills

Work from a fresh clone at the commit in the first record. Follow only [README.md](README.md). If a step is
unclear, that is a finding: write it down instead of asking the author.

```bash
npm run drills -- --operator operator-b --out drills/records/operator-b.json
```

The label is a role, never a name or an address. Then compare:

```bash
npm run drills -- --signoff
```

It lists everything that still blocks signoff, and fails until nothing does. A named person then signs in the
issue. Do not edit a record: it carries its own digest. Add yours in a pull request, with your findings.

The program cannot tell whether two labels are two people. The reviewer has to check that.
Use `--simulated` for rehearsal records. CI is marked simulated automatically. These records are excluded from the two-operator requirement. The pilot support scenario has additional detection and verification measurements. [Pilot checklist](pilot-support.md#remaining-operator-checklist)

## What the drills show

Each runs on synthetic data in its own temporary folder. [`drills/manifest.json`](../../drills/manifest.json) lists
what is expected and who decides. A record holds the time to halt and to restore, the records lost and the
risk that remains.

They do not show how long real data takes, whether a power cut is survived, or that the real authority, tools,
sandbox, index, ledger or model behave the same. Repeat them when those modules are connected. They say nothing
about StudioOS, whose release rollback and database recovery are separate and have their own runbooks.

## StudioOS baseline

Read at `3623f3b15ad60125d276023c5792a72af5f82527`, compared with `cac104bc9730cf2c80942a48e9d924b1fb06a669`:
`documentation/README.md`, `engineering-notifications/README.md`, `engineering-slack/README.md`,
`cloudflare-archive-observer/README.md` and `.github/workflows/cloudflare-worker-deploy.yml`. The three services
describe themselves as disabled candidates, so nothing here depends on them. The research documents that the
issue names were not read.
