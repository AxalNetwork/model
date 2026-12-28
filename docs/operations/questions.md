# Ask an engineering question

One command answers questions about one pinned commit. It joins the mirror, the code graph, the workflow map, the
search and the incident reader. It works offline, writes nothing, and has no model in it. Every sentence of an answer is
either a fact that a fixed rule read from the source, the exact words of a document, or a dated observation.

## Try it

This makes a small invented product with a snapshot, an index, rights and one failure. It prints the path of a
configuration file. Use a new folder outside every Git checkout.

```bash
npm run -s ask -- example --dir ~/axal-ask-example
```

```bash
echo "Which Worker handles POST /api/ventures/1/stage?" | npm run -s ask -- --config ~/axal-ask-example/ask.json
```

```bash
echo "Which permissions protect POST /api/ventures/1/stage?" | npm run -s ask -- --config ~/axal-ask-example/ask.json
```

```bash
echo "What is the pitch deck upload limit?" | npm run -s ask -- --config ~/axal-ask-example/ask.json
```

The third one refuses: two documents of the example disagree. `npm run -s ask -- forms` lists every question with a
fixed form. Any other question is searched in the text that the reader may see. The observation in the example is
fresh for one hour, so the question about the failure refuses after that.

## Transcript

Synthetic data. Times and ids differ on your computer.

```text
$ echo "Which D1 tables are involved in POST /api/ventures/1/stage?" | npm run -s ask -- --config ask.json
Partial answer (READER_LIMITED, UNRESOLVED_RELATIONSHIPS)
  [1] POST /api/ventures/:venture/stage reads table user_sessions, in cloudflare-worker/src/auth.ts#requireAuth
      cloudflare-worker/src/auth.ts:2
  [2] POST /api/ventures/:venture/stage reads table venture_members, in cloudflare-worker/src/routes/ventures.ts#route:POST /:venture/stage
      cloudflare-worker/src/routes/ventures.ts:9
  [3] POST /api/ventures/:venture/stage writes (update) table ventures, columns stage, in cloudflare-worker/src/routes/ventures.ts#route:POST /:venture/stage
      cloudflare-worker/src/routes/ventures.ts:12

Not resolved:
  no replay key was found for the writes; whether one is needed is not known

Limits:
  This is read from source at one commit. It does not show what is deployed, or that a request was made.

example/studio @ 26c095173f83d9667958750bbd030c82146f0a2f
confidence: source-rule · observed: nothing live · checked: 2026-12-27T18:32:10.916Z
digest: sha256:6b1febea1d865763c873bc46f8c462689ae6068a89298e0746e6cb2e795e044a
```

`READER_LIMITED` appears because the reader of the example may not see one file. It appears in every answer from the
source, whether or not that file matters, so it does not reveal that something was hidden this time.

## The result

`--json` prints the record. The text for people is made from the same record.

| Field | Meaning |
| --- | --- |
| `status` | `answered`, `partial` (true, but something is open) or `abstained` |
| `form` | The rule that took the question. `passages` is a search |
| `reasons` | Codes from the table below |
| `claims` | `source_fact`, `quote` or `observation`, each with the places that support it |
| `conflicts`, `leads` | Passages that disagree, and places to look. Neither is an answer |
| `unresolved` | What could not be followed and could change the answer |
| `confidence` | `source-rule` has no number: a rule found it or not. `calibrated-search` has the number of the retrieval module |
| `commit`, `snapshot` | The pinned commit, and the digests of the manifest and the graph |
| `permissions` | The lanes of the reader, and whether the reader sees the whole commit |
| `observedAt` | Time of the newest observation. `null`: the answer says nothing about a running system |
| `digest` | Over everything except `checkedAt` |

The exit code is 0 for an answer or a partial answer, 3 for no answer, 4 for a replay that differs, and 2 for a wrong command
or configuration.

To check an old answer, save it with `--json` and ask again. The digest is the same as long as the evidence, the
rights and the code are the same.

```bash
npm run -s ask -- replay answer.json --config ~/axal-ask-example/ask.json
```

## Why it refuses

| Reason | What to do |
| --- | --- |
| `SERVICE_DISABLED` | `enabled` is false in the configuration |
| `QUESTION_INVALID` | Empty, longer than 500 characters, too vague, or with control characters |
| `PROJECT_MISMATCH` | The reader or the observations belong to another project or repository |
| `RIGHTS_DENIED` | No valid decision lets this reader search this commit, or it was withdrawn. Ask the owner of the source |
| `REVOCATIONS_UNAVAILABLE` | The access file or its list of withdrawals is missing, damaged or older than the index |
| `SNAPSHOT_MISSING`, `SNAPSHOT_MISMATCH` | Graph, manifest, index and source are not all there, or not all for the pinned commit. Build them again |
| `SNAPSHOT_CHANGED` | A newer graph became active during the question. Ask again |
| `NOTHING_FOUND` | The reader sees everything, and nothing matches |
| `NO_VISIBLE_EVIDENCE` | Nothing that this reader may see. It does not say whether more exists |
| `AMBIGUOUS` | A name has several meanings. Use one of the places |
| `WEAK_EVIDENCE`, `CONFLICTING_EVIDENCE`, `OUTDATED_EVIDENCE` | The text does not carry an answer. Read the places yourself |
| `EVIDENCE_WITHDRAWN` | A source was withdrawn while the answer was made |
| `NEEDS_LIVE_OBSERVATION` | The question is about a running system, and there is no admitted observation. Source, a merged PR and a green CI run never count as one |
| `OBSERVATION_STALE`, `OBSERVATION_REFUSED` | The observations are too old, or one of them is not valid |
| `UNRESOLVED_RELATIONSHIPS`, `READER_LIMITED` | Not refusals: the answer is partial. See `unresolved` and `permissions` |

## Use it on a real snapshot

The configuration, and everything it names, is private. Keep it in a folder that only you can open, outside Git. Paths are
relative to the configuration file.

| Setting | Content |
| --- | --- |
| `project`, `repository`, `commit` | What may be asked about. A question cannot change them |
| `graph` | The state folder of [the graph](../graph/README.md) |
| `source` | The bare Git folder of [the mirror](../mirror/README.md) |
| `index`, `access` | The index and the access file of [the search](../intake/RETRIEVAL.md) |
| `operations` | `{ "scope", "observations" }` for [the incident reader](../incidents/README.md), or `null` |
| `observationMaxAgeMs` | How old an observation may be |

The rights are read again before every answer leaves. To withdraw one file, add a withdrawal with its content digest to the
list in the access file. A withdrawal under the key of the repository ends all of it.

## Limits

- Facts come from static rules. They say what the source holds at that commit, never what is deployed or what happened.
- "No check of the sponsor was found" is not a defect by itself. A person decides whether one is needed.
- The access file is trusted. The command does not prove who is typing (#4).
- The quality of the search on real questions has not been measured by an independent person (#5, #9).
