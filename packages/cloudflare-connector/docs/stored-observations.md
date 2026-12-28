# Stored observations and their identifiers

The identifier of an observation has two versions. Version 1 left the environment out, so `site` in staging and `site` in
production had one identifier. Version 2 contains it. This page says how to read records of version 1 as evidence, and
how to go back. Everything here is offline. No stored production records are known, and no migration runs by itself.

| Version | `schemaVersion` | The identifier covers |
| --- | --- | --- |
| 1 | `axal.cloudflare.observation/1` | signal, metric, account, alias, labels, window, time of the read |
| 2 | `axal.cloudflare.observation/2` | the same, and the environment |

## Where an identifier is kept

| Place | Kept? | After the change |
| --- | --- | --- |
| `examineReadings`, `coverageOf`, verdicts, `reasonAbout` | No, only while the program runs | Nothing to do |
| `cf_episodes` and `cf_timeline` of the supervisor | Yes, as the text `observation:obs_…` in the evidence of an incident | The text stays. `resolveId` says what it means today |
| Records for the incident engine: `evidenceDigest` | Yes, in the checkpoint of that engine | A digest covers the identifier, so a read before and after the change has two digests. The engine knows a fact by other fields, and neither digest is rewritten |
| Plans, approvals, operations, posture, inventory | They hold no identifier of an observation | Nothing to do |
| Whole observations | Nothing stored them until now | `EvidenceArchive` is the first place, for both versions |

## Reading old records

```ts
const archive = new EvidenceArchive({ db });
archive.import({ records, receipts });          // the exact stored texts, and what the host signed
const stored = archive.read(keys);              // or reconcile(records, receipts, keys) without a database
const verdicts = detectStored(stored, clock);
```

A record of version 1 counts only when a signed receipt covers its exact bytes and names the environment of the resource:

```json
{"schemaVersion":"axal.cloudflare.observation-receipt/1",
 "scope":[{"alias":"site","kind":"worker","environment":"staging","account":"main"}],
 "records":["sha256:…"]}
```

The host signs this text with Ed25519. The reader needs only the public key. No such receipts existed before, so whoever
holds old records also has to have a host that can truthfully say what its session was allowed to read.

An accepted record gets its new identifier, and is then the same as if it had been read today. An entry in `aliases`
keeps the old and the new identifier, the digest of the original, the receipts, and what the record itself said about its
environment.

Everything else is in `withheld`, with a reason. It is never used, never counts as zero, and is never forgotten:

| Reason | What it means |
| --- | --- |
| `RECORD_INVALID` | Not one record of a known version, written exactly as `JSON.stringify` writes it |
| `ID_MISMATCH` | The identifier does not belong to the content |
| `RECEIPT_MISSING` | No valid receipt covers these bytes. A record that somebody changed ends here |
| `ENVIRONMENT_MISSING` | The signed scope does not name the resource. An alias like `site-staging` is no answer |
| `ENVIRONMENT_AMBIGUOUS` | Signed scopes name it in two environments |
| `ENVIRONMENT_CONTRADICTED` | The record names another environment than the signed scope |
| `ID_CONTESTED` | One identifier, old or new, stands for two contents. This holds even when both are signed |

A record without a receipt can contest a signed one. That can only turn an answer into "unknown", never into good news.
Find the original by its digest and decide what to do with it.

**Good news.** A withheld record can hide a newer or worse number. `detectStored` therefore answers
`EVIDENCE_WITHHELD` instead of `normal` for its resource, and for every resource when nobody knows what it was about. So it
proves neither health nor recovery. Bad news stays bad news. `detect`, `recoveryOf` and `toReading` refuse a record of
version 1 with `IDENTITY_OUTDATED`.

**The same answer every time.** `reconcile` depends only on the set of originals. Order, repeats, another start and an
import that stopped halfway do not change `digest`.

## The archive

`EvidenceArchive` keeps the original texts in two tables that refuse changes and removals. What is worked out from them is
never stored. An import is taken completely or not at all.

| Code | When |
| --- | --- |
| `ARCHIVE_FULL` | More than 50,000 records or 5,000 receipts. Nothing was added |
| `RECORD_TOO_LARGE` | A text of more than a million characters |
| `PRIVATE_DATA` | A text with what looks like a secret |
| `ARCHIVE_DAMAGED` | A stored text no longer has its digest. Restore a backup, and keep the damaged file |

`read` works in memory. The limits of the archive are its bound.

## Runbook

**Before.** Copy the database with `backupTo`. Note the digest of `read` if the archive already has records.

**Forward.** Import the originals, then the receipts. Read twice and compare the digests. Look at each entry of `withheld`
before you rely on anything.

**After a crash.** Run the same import again. `added` counts only what was missing.

**Back.** Start the earlier version. The originals of version 1 are unchanged, byte for byte, and the earlier tables were
not touched. The earlier version does not know version 2, so it must not read those records. Going forward again needs no
repair.

**Rehearsal.** `automation/test/stored-evidence.test.ts` does all of this with synthetic records and a key that it makes
itself. A rehearsal on real records needs its own approval.
