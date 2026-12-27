# Maintenance

**Status:** proposed. Issue #39.

[operations.md](operations.md), [checklist.md](checklist.md), [qualification-matrix.md](qualification-matrix.md),
`contracts/tool-pins.json` and `contracts/public-exports.json` are generated. A test fails when one is out of date.
Read the difference before you commit it: a changed pin means that a client sees another tool.

```bash
node packages/cloudflare-connector/tools/docs.ts
```

## API changes

1. Download [Cloudflare's OpenAPI document](https://raw.githubusercontent.com/cloudflare/api-schemas/main/openapi.json)
   outside the repository.
2. See what changed for the operations in use:

   ```bash
   node packages/cloudflare-connector/tools/openapi.ts <openapi.json> --check
   ```

3. Read the changelog of the product. The document does not always name permissions, limits or totals.
4. Change the operation. Then write the extract with the same command without `--check`, and make the
   reference again.
5. Run the tests. A changed operation has a new digest, so its old cursors and exact approvals end.

An operation goes in with its endpoint, permission, paging, plan, risk and approval, a route in the mock,
and an entry in the reference. If the document does not state something, write that it does not.

## Upgrades

- A new version 3.x may add operations and fields. Consumers must ignore fields they do not know.
- A new operation needs a new grant. No update gives anybody more access.
- To go back, use the earlier commit. The host stores the audit log of the engine, the shared state and
  the request quota. Keep the files. Without the shared state, a revoked token could be installed again. Without the
  quota, every limit starts again.

## Incidents

**A credential may have leaked:** delete the token at Cloudflare first. Call `revoke` or `revokeToken`, revoke the grant and look in
the audit log for reads since the last known good time. Create a new token, and never reuse the reference
for another account.

**`RESPONSE_SCOPE` or `RESPONSE_UNSAFE`:** nothing reached the caller. Revoke the grant, keep the audit
entry, and check whether the profile names the right account. For `RESPONSE_UNSAFE`, find the credential in
the named resource and replace it.

**A read by the wrong project:** revoke the project's grants, which also stops reads that are running. Run
`assertSeparated` over all profiles.

**The audit log cannot be written:** every read ends with `INTERNAL`. Repair the database. Do not turn the
log off.
