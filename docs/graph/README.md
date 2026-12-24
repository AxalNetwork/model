# Code graph (#8)

`src/graph/` indexes the files a mirror manifest admits: TypeScript, JavaScript, JSX, Python, SQL, Worker
configuration, workflows and decision records. Every node and edge cites a commit, path, line and byte range.

```bash
node --disable-warning=ExperimentalWarning src/graph/cli.ts build --git-dir DIR --out DIR [--commit SHA] [--full]
node --disable-warning=ExperimentalWarning src/graph/cli.ts callers 'src/auth.ts#requireAuth' --out DIR
```

The queries are `info`, `definition`, `references`, `callers`, `impact`, `tests`, `decisions`, `table` and `route`.
Types are in [`contract.ts`](../../src/graph/contract.ts). `Graph.at(commit)` refuses any other commit.

## Parsers

| Language | Parser | Why |
| --- | --- | --- |
| TypeScript, JavaScript, JSX | The TypeScript compiler API | Already a dependency. It gives scopes, so a parameter that hides an import makes no false edge |
| Python | `ast` from CPython, in a separate process | Exact grammar, no new dependency. The source is parsed and never run |
| SQL | A small tokenizer for SQLite | It also reads SQL inside template strings, where a table name can be computed |

Tree-sitter was not used: it has no scope analysis and would add native packages.

## Accuracy

Two inventories of source windows were chosen with a fixed seed and labelled by hand by model sub-sessions that did
not see the indexer or its output. Both were frozen in Git before scoring. The issue asks for 95% of symbols and 90%
of dependencies.

| Inventory | Run | Symbols found | Dependencies found | Dependency precision |
| --- | --- | --- | --- | --- |
| `inventory`, 55 windows | First | 577 of 577 | 759 of 772 (98.3%) | 98.3% |
| | After fixes | 577 of 577 | 769 of 772 (99.6%) | 96.7% |
| `holdout`, 34 windows | **First** | 240 of 241 (99.6%) | 560 of 580 (96.6%) | 95.7% |
| | After fixes | 241 of 241 | 566 of 580 (97.6%) | 96.8% |

The first hold-out run is the fairest figure. Three things qualify these numbers:

- **The scorer missed two faults.** At the first hold-out run, some functions held in a `const` were indexed twice and
  a few rows were lost when a buffer was written. Module tests found both. The scorer now counts a double as an error,
  and the build stops if a row is lost or a resolved edge has no end.
- **The labels are not human.** The annotators knew the naming rules, and no person has checked the labels.
- **Some differences are about labels.** On the hold-out, all 14 remaining misses are the right fact under
  another name: the annotator gave calls inside a named local function to the module, or cited SQL one line later. The
  labels were left as they were. In `inventory`, 22 extra path mentions are abbreviated paths that do resolve.
- **Agent tools were not measured.** The graph holds 95 of them, and neither inventory has a window that declares one.

```bash
node --disable-warning=ExperimentalWarning src/graph/score.ts --graph DB --inventory fixtures/graph/holdout --misses
```

## StudioOS at the pinned commit

Commit `cac104bc9730cf2c80942a48e9d924b1fb06a669`, indexer `extract/4+link/2`, 20,124 files, digest
`sha256:574dc083a59ae83129a9713db4c737c0f043ec19c4709d59131fedc2edb26e68`.

| Unresolved | Count | Resolved | Main reasons |
| --- | --- | --- | --- |
| Imports | 170 | 56,502 | 153 have a computed path |
| Calls | 54 | 546,775 | The target module is computed, excluded or absent |
| References | 176 | 409,412 | The same |
| Requests | 84 | 4,255 | 50 have a computed method, 9 a computed URL |
| Mounts | 108 | 2,444 | Mostly tests that build a router in an expression |
| Bindings used | 1,346 | 18,031 | Not in the Worker configuration: secrets and optional variables |
| Table reads and writes | 616 | 89,236 | 462 have a computed name, 154 name no known table |
| Decisions to files | 710 | 28,714 | The decision names a file that has since gone |
| Files to decisions | 414 | 50,580 | No heading for that decision was found |

Another 730,314 method calls on values of unknown type are counted per file, but no edge is claimed. Every unresolved edge is
a row with a reason, and queries report the ones that could hide a result.

These frontend requests have no matching route at the pin. They may be real defects, and a StudioOS owner should check
them: `GET /api/dashboard/stats`, `/api/legal/spinout/:x`, `/api/auth/dev/quick-login`,
`GET /api/kyc/businesses/:id/link-account`.

## Repeatability and speed

| Build | Extract | Link | Compose | Write |
| --- | --- | --- | --- | --- |
| Cold, 4 threads | 52.9 s | 25.7 s | 1.3 s | 19.9 s |
| `3623f3b` to `cac104b` | 1.3 s | 1.7 s | 1.3 s | 5.1 s |

The second build linked 6 files and rewrote 11. Its 2,126,016 rows are identical to those of the clean build. A test
repeats this comparison over 25 random edits with a fixed seed. A cold build peaks at about 2.5 GB of memory, the
database is 251 MB, and a query takes 2 to 5 s from the command line, including opening the file.

## Limits

- A static edge does not say that code runs. Calls through values, dependency injection and reflection are not followed.
- `impact` stops at distance 2 by default, because hub files reach most of the repository at 3.
- Conventions such as the generated route registry are written in `conventions.ts` and will drift with StudioOS.
