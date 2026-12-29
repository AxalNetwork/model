# Verified engineering memory

Keeps lessons from fixes, rejected patches, failed approaches, decisions, security findings and incidents. A
lesson is served only after independent review, and only while it still fits the code. This implements
[issue #21](https://github.com/AxalNetwork/model/issues/21).

**No real lesson has been admitted.** Every record in the tests is invented.

## Five stores

Each store is its own file. `STORES` in `src/memory/stores.ts` is the rule set.

| Store | Who opens it | Kept | After a withdrawal |
|---|---|---|---|
| Research | Readers read, the operator writes | While its rights last | Blocked at read, then text, index, vectors and answers go |
| Commit graph | Readers read, the operator writes | While its commit is pinned | The same, by repository key |
| Task cache | Readers and the operator, one task at a time | At most one day | Blocked at read, then deleted |
| Verified experience | Readers read; curator, reviewer and operator write | 180 days after leaving service | Blocked at read, then a tombstone without text |
| Sealed evaluation | The scorer only | Until retired | The scorer retires the case |

The roles in this table stop mistakes in one process. They do not stop a hostile process running as the same
user. For that, run each role as its own operating system user.

## How a lesson becomes trusted

1. `stage` checks the evidence: exact records, permitted and observed sources, at least one original source, and
   what its kind needs. An accepted fix needs an accepted review and passing test receipts. A lesson about what
   to avoid needs bounds and exact files. Sources from the repository, tests and the review of the change must belong to the
   base or the change that the lesson names, and that review must have seen those very tests after they ended. A claim that is
   disputed, out of date or withdrawn stops the lesson, and so does evidence that contradicts it. `high` confidence needs a
   test that ran (or a recorded decision) and no claim that is only inferred or reported.
2. It refuses transcripts, raw logs, secrets, text that gives orders, and overlap with sealed evaluation cases.
3. `admit` needs an accepted `Review` of that exact text, then a `memory_admission` `Decision` by a person. The
   author of the lesson, or of the change behind it, can be neither.
4. Another current fix on the same topic is a conflict. Both stop being served until a person settles
   it with `resolve`, in a decision that names every loser, or until a new lesson names the one it replaces.

`lookup` repeats the checks on every read, and also checks expiry, withdrawals, changed symbols, changed
dependencies and newer decisions. With the facts to hand it checks more:

- `change`: a fix that was taken back, never merged or still open gives no advice, and a warning against a patch ends once the patch is merged.
  `changeStates` works this out from the history, the pull requests and the reverts. Taking back a revert puts the change in force again.
- `document`: a lesson from a document ends when that document has a newer version or is gone.

`unchecked` on each result names the checks that nobody could make. Each lesson comes with its author, reviewer, approver and evidence.

`refresh` and `contradict` make a lesson stale for good. If a fact is only missing, the lesson is hidden and not retired. Reverting the code does not bring it back.

## Signatures and rights

`signedTrust` answers two questions again at every use, so a change hides a lesson at the next read:

- **Is it genuine?** A decision must be signed, still stand, and come from someone who may take each of its actions. A review
  must be signed by an active principal with the review role. That principal must answer to another controller than the author,
  so two sessions of one account are never independent. The same holds for the author of the change that the lesson is about. `ReviewProofs` keeps the reviewers' signatures.
  **Whoever admits a lesson or settles a conflict must be just as independent.** Someone with two accounts can no longer write with one and admit
  with the other. The same holds for whoever approves a generation and whoever built it (`createdBy`), so a builder must be in the directory.
  If a controller changes later, or a person leaves the directory, the lesson is hidden at the next read. For the
  builder that is the whole generation, and the one before it is used if it still passes.
  A reviewer takes a review back with `withdraw`, signed as `revocation` over `withdrawalOf(review)`. That is final.
- **May the source be used now?** The rights gate is asked for each source. A lapsed permission, a denial, another purpose, a
  new revision or a withdrawal by bytes hides the lesson. If the rights cannot be read, nothing is served.

`src/memory/test/signed.test.ts` runs this against the real policy engine with real signatures and invented people.

## Start here: `signedMemory`

`signedMemory` in `src/memory/signed-memory.ts` puts everything together, with no field for a caller to fill in by hand:

```ts
const { memory, proofs } = signedMemory({
  root, role: 'curator', project, policyVersion, clock, authority: engine, directory, proofs: database,
  rights: { decisions, ledger, purpose }, holdout: { port, scope, reviewer, cases, maxKeysOnly, record },
});
```

`authority` is the policy engine and `directory` its list of people. Without `holdout`, the memory serves lessons and refuses to stage one.

## The sealed set, asked over a border

The scorer does not have to hand over the holdout file. `holdoutPort` runs beside the sealed set. It gets the text of a lesson
and answers `clear` or `overlap`, signed. `boundGuard` runs beside memory and counts anything else as no guard:

- no answer, an unsigned or changed one, or a signature by anyone but the named keeper of the set;
- an answer about another text, pack, split, version, evaluation policy or candidate;
- an answer more than five minutes old;
- a set that is smaller than the published one, or more cases guarded by name alone than allowed.

The receipt holds digests, counts and that one word. It names no case and gives no measure of closeness. `record` keeps it
beside the admission. A keeper should still limit how often one writer may ask, because many answers together tell something.

If the keeper wants a permission for each question, `holdoutQuestion` gives the exact question, with its digest and the digest of the lesson, before memory asks it.
Memory asks the same question when it stages a lesson and when it admits it.

When a new set is sealed, call `recheckHoldout`. It asks again about every lesson in service and retires those that overlap.

## Copies on other machines

`buildGeneration` makes one reviewed set. `GenerationStore.activate` checks the manifest, payload, approval,
allowed sources, activation time and withdrawals before it moves the active pointer. A failed or partial
transfer, or a set that contradicts itself, leaves the old set active. A damaged active set falls back to the previous one if that is still safe and was not rolled back,
and otherwise nothing is served.

`purge` deletes every held generation that contains a withdrawn source. If that was the active one and no
safe one is left, lookups stop until a new generation is approved.

## What it needs from others

- **Identity (#4).** `signedTrust` connects the policy engine. See below.
- **Sealed cases (#5, #24).** The keeper of the sealed set runs `holdoutPort`, or makes a file of hashes with `SealedStore.holdout`.
  Without one of them no lesson can be staged.
- **Answers from retrieval.** `toRecords` returns the `sourceKeys` a lesson needs, with the digest of each whole file. Its `origins` say where
  a cached copy came from, down to the page. Pass `serves` of the index to `TaskCache.get` and `documentState` to the code state, so that a page that is held back
  later takes the copy and the lesson with it.
- **Code state (#8).** `symbolDigests` makes symbol digests from the code graph and the files of one commit. The
  caller supplies the current versions of dependencies and digests of decisions.

## Measuring retrieval

```sh
node src/memory/test/bench.ts
```

It fills one store with invented lessons from twelve areas. Beside each right lesson stand others on the same file with the same words, each with one
fault: not reviewed, changed symbol, reverted, never merged, withdrawn, expired, superseded, in conflict, or from another repository.
On 28 December 2026, with 288 lessons and 24 questions:

| Question | Right lesson first | Among the first five |
|---|---|---|
| File and words, or the file alone | 24 of 24 | 24 of 24 |
| Whole source folder, in the words of the lesson | 20 of 24 | 22 of 24 |
| Whole source folder, in other words | 16 of 24 | 18 of 24 |

No faulty lesson was shown, and none for a file without a lesson. One lookup among 432 lessons took a median of 23 ms on a shared
4-core machine. The questions and lessons have one writer and are not blind, so these figures compare versions of this
code. They do not say how well it will do on real lessons. Words alone find too little: always pass the files.

## Known limits

- The sealed-case check finds shared names, issue numbers, shortened commits, eight equal words in a row, whole sealed texts of five to seven words, retellings and renamed code. On 40
  held-back pairs from another writer it caught 40 of 40 light and 37 of 40 heavy retellings, and 35 of 40 when these stood
  inside other text. It wrongly stopped 0 of 40 texts on the same subject and 3 of 400 random StudioOS passages. A translation
  or a retelling with other subject words still passes, so a reviewer has to look.
- Sealed cases should list their fix commit and issue as keys, not the base commit, which many lessons share.
- Of a sealed case without a text of at least five words, only the names are guarded. `HoldoutGuard.keysOnly` counts these cases.
- If the bytes of a source were never noted, any withdrawal that names bytes hides the lesson.
- A holdout file lets its holder test guesses, so treat it as private. Files of the format `holdout/1` are refused: make them again.
- Order-giving text and raw logs are found by pattern. A reviewer still has to read the lesson.
- Conflicts depend on topic names. `stage` also returns lessons on the same symbols for the reviewer to compare.
- A lesson about an architecture decision has to name that decision. One about an incident or security finding may name no symbol. Then only a changed
  dependency, a changed decision or its expiry can hide it.
- A purge says `TEXT_STILL_IN_LOG` while another program is reading the store. Run it again once that has ended.
- A cached note without the digest of its file is hidden by any withdrawal that names bytes.
- Backups made before a purge still hold the text. Reads from them are refused, but the files need deleting.

Lessons never train a model. Nothing in this module writes weights or exports training data.
