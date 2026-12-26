# Using the contracts

The six record types share one envelope: `schemaVersion`, `kind`, `id`, `project`, `taskId`,
`sourceSha`, `policyVersion`, `createdAt`, `actor`, `links` and `digest`.

| Record | Says | Grants permission? |
| --- | --- | --- |
| Task | What should be done, within which paths, budget and deadline | No |
| SourceRef | Which revision of which source was seen, and the right to use it | No |
| Claim | One checkable statement and its evidence | No |
| Decision | That a human or a policy approved one exact subject | Yes, for that subject only |
| OperationReceipt | What one attempt did | No |
| Review | An independent verdict on one exact subject | No |

## Create, validate, store

```ts
import { nowUtc, openDatabase, RecordStore, seal, systemClock, validateRecord } from '#shared';

const claim = seal<'Claim'>({ kind: 'Claim', /* every field except schemaVersion and digest */ });

const result = validateRecord(untrusted, { project: 'studioos-engineering', kind: 'Claim' });
if (!result.ok) return refuse(result.issues); // [{ code, message, path }]

const store = new RecordStore(openDatabase('.axal/records.sqlite', { clock: systemClock }), 'studioos-engineering');
store.put(result.record); // 'inserted' or 'duplicate'; throws DIGEST_CONFLICT
```

`sealed` and `validated` mean well formed and unchanged. They do not mean true, authentic or allowed.

## Check an approval

```ts
const refusal = decisionRefusal(decision, { subject: task, action: 'task.run', policyVersion, now: nowUtc(clock) });
```

`null` means the decision covers this action on this subject now. Check it at each use, including
after a resume. You must also check revocation and the identity of the decider (#4).

## Fields that need care

- **`sourceSha`** is the full StudioOS commit that the task is pinned to. Every record has it, including
  one about a private document. The document's own revision goes in `revision`.
- **`Decision.actions`** names the uses it allows, for example `rights.index` or `rights.train`. A use
  that is not listed is not allowed.
- **`Claim.links`** takes up to 200 links, so a claim can cite several spans, one SourceRef for each.
- **Nullable fields** are required. `null` means "known to be absent"; a missing field is an error.
- **`cost.billedMicros`** is `null` when the charge is unknown. Never write zero for unknown.
- **`effect: "unknown"`** means that something outside the process may have changed. Reconcile before any retry.
- **Paths** are literal. A trailing slash grants the subtree. There are no globs.
- **`TaskState`** lives in the planner, not in the Task record, which never changes.
- **`Artifact`** links point at any other blob by digest. The producing module defines its format.

## Errors

| Code | Cause |
| --- | --- |
| `INVALID_JSON`, `NOT_CANONICAL`, `RECORD_TOO_LARGE` | The input is not a usable JSON value |
| `UNKNOWN_KIND`, `UNSUPPORTED_SCHEMA_VERSION` | This validator does not know the record |
| `SECRET_DETECTED`, `PRIVATE_REFERENCE` | The record contains data that must not be stored |
| `SCHEMA_INVALID`, `SEMANTIC_INVALID` | A field or a rule between fields is wrong |
| `PROJECT_MISMATCH` | The record belongs to another project |
| `DIGEST_MISMATCH`, `DIGEST_CONFLICT` | The content changed, or the id already has other content |
| `MIGRATION_DRIFT`, `STORAGE_CORRUPT` | The database does not match the code, or is damaged |

Modules define their own codes in the same `UPPER_SNAKE_CASE` form and throw `AxalError`.

## Your own storage and schemas

Call `db.migrate('<module>', migrations)` with your own tables, prefixed with your module name. Use
`compileSchema` for your own JSON Schemas. They can reference
`https://axal.vc/model/contracts/v1/common.schema.json#/$defs/...`, which resolves locally. The
address is an identifier and nothing is downloaded.
