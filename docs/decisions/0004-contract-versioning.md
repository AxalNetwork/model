# 0004: Contract versioning

**Status:** proposed. **Issue:** #2.

## Decision

1. Each record carries an exact `schemaVersion`. A validator accepts only versions it lists, and
   refuses everything else. It never guesses or upgrades a record.
2. Unexpected fields are refused. A producer cannot add a field that a consumer silently ignores.
3. Any change to what validates, even a new optional field, gets a new version. Once version 1.0.0
   is merged, its schema files do not change.
4. A compatible change is a minor version. Validators then list both versions. A breaking change is a
   new major version in `contracts/v2/` with a documented migration.
5. The digest is SHA-256 over RFC 8785 canonical JSON of the record without its `digest` field.
6. A record is immutable. A correction is a new record that links to the old one with `supersedes`.

Until the foundation PR merges, 1.0.0 is a draft. Consumers pin the commit they built against, and
every change is announced on #2.

## Consequences

Adding a field costs a version. That is intended: six sessions depend on these files. Data that only
one module needs belongs in that module's own schema, linked by digest.
