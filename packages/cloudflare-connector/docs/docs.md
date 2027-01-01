# Maintenance

**Status:** proposed. Issue #39.

[operations.md](operations.md), [checklist.md](checklist.md), [qualification-matrix.md](qualification-matrix.md),
`contracts/tool-pins.json`, `contracts/tool-profiles.json` and `contracts/public-exports.json` are generated. A test fails when one is out of date.
Read the difference before you commit it: a changed pin means that a client sees another tool.

```bash
node packages/cloudflare-connector/tools/docs.ts
```

## Live results

`contracts/qualification.json` is the only source of the live state. All three generated pages use one report from it, so
they cannot disagree. It is empty: **0 of 56 operations are live-qualified.** Nothing in this section permits a
live read.

### The records

| Record | Signed by | Says |
| --- | --- | --- |
| `approval` | owner | Which operations, by digest, on which test account, by which operator, within which 24 hours at most, with how many requests |
| `receipt` | operator | One observation: operation, version, tool pin, commit, client, time, result, number of requests, digest of the evidence |
| `validation` | validator | A second person looked at the evidence with this digest, and accepts or rejects it |
| `withdrawal` | any of the three | The receipt no longer counts, and why |

Records are signed with Ed25519. `contracts/qualification-trust.json` says who holds which key and in which role. It has no
keys yet. **Only the owner adds or changes a key, in a reviewed commit.** A record cannot name its own reviewer.

`project` in `tools/qualification.ts` checks the whole ledger and works out the states. `signRecord` signs a record.
The order of the records never matters. One bad record stops the generator with a list of codes, because a ledger
with a bad record may also be missing one.

### What counts

- An operation passes with a receipt of the current operation, version and tool pin that a validator accepted. The
  validator is independent of the operator and the approving owner, including when one holder has several keys.
- A failure, a rejected or withdrawn receipt and a revoked key count against the operation. Only a validated pass that is
  **newer** than all of them helps. A pass and a failure at the same time are a contradiction, and nothing passes.
- A newer receipt awaiting validation leaves the result open. A withdrawal never improves a state. A failure cannot be withdrawn.
- Each client is judged by itself. A failure through one client is not outweighed by a pass through another.
- A client can only be **refused** for a host-only operation. The matrix counts that separately, never as a pass.
- The report ages a receipt against the current clock. An old `asOf` cannot preserve an expired pass.
- A live report covers the connector commit in the reviewed trust pin, even when two revisions share the same operation
  and tool digests. Historical receipts for other revisions remain readable without qualifying the reviewed revision.

### Add a result

1. The operator keeps the evidence in private storage. It has no response body, token, account id or
   resource name in Git, also not in a comment.
2. `scopeDigest` is the digest of a description of the test account with a random value in it, so nobody can guess the
   account from it. `reference` is an issue, pull request or comment of this repository, and nothing else.
3. The validator opens the evidence, computes its digest and works through the [checklist](checklist.md). Then they sign
   `accepted` or `rejected`. For both, the time is the time of signing.
4. Add all records and set `asOf` to the present time. Withdraw a record by adding a signed withdrawal.
5. An independent reviewer reconciles the complete ledger against the run log. In the reviewed trust file, `live.connectorCommit`
   names the candidate and `live.ledgerDigest` records the result of `ledgerDigest(ledger)` from `tools/qualification.ts`.
   Run `docs.ts` after that review. The live generator refuses a nonempty ledger without this pin or with a different snapshot.

The snapshot digest covers the ledger time and every distinct signed record. Shuffling or repeating records leaves it
unchanged. Removing a receipt after review changes the digest, and the reviewer must reconcile the full run log before
updating the pin.

Version 3 of the file replaces versions 1 and 2, which never held a result. `migrate` accepts only an empty one.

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

- A new version 4.x may add operations and fields. Consumers must ignore fields they do not know.
- A new operation needs a new grant. No update gives anybody more access.
- Follow the [installed upgrade and rollback guide](operator-guide.md#installed-31-to-40-rehearsal). Retain
  the audit prefix and live quota file. Restore a predecessor rate file only after the longest quiet period
  and after verifying the record of withdrawals and manifest revision changes. Keep the host stopped if
  any part of that record is unavailable.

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
