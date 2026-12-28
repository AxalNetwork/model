# Repair fixtures

Small synthetic defects that test the runner and the review. The solutions are public, so these cases
never measure a model.

| Folder | Content |
| --- | --- |
| `base/` | The tree with the defect |
| `oracle/` | Tests that fail on the base and pass after the repair |
| `solution/` | The files that the reference repair changes |
| `hidden/` | Extra tests that only the reviewer runs |
| `judge/` | Public questions with answers for the judge outside the process, for the TypeScript cases |

`modeledOn` in `case.json` names the StudioOS file whose shape the code follows, or says that there is none. No product code is copied.
The React and Hono cases use small stand-ins for those libraries.

Code is stored as `*.ts.txt` so that root tools do not compile it. After an edit, run
`node src/runner/approve-fixtures.ts` and have the new digests reviewed. An unapproved fixture does not run.
