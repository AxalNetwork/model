# What intake, retrieval, memory and research use from other sessions

## Shared contracts (issue #2)

Built on `#shared` at commit `5c114e7` of [PR 42](https://github.com/AxalNetwork/model/pull/42): canonical
digests, `AxalError`, record validation and the test records. Refusals from this module carry the code
`INTAKE_REFUSED`.

| Shared record | How it is used |
|---|---|
| `Decision` with `decisionType: "rights"` | `rightsFromDecision` turns it into the per-use form the rights gate evaluates |
| `SourceRef` | The exact revision a rights decision is about |

The actions that grant each use are `rights.store`, `rights.index`, `rights.retrieve`,
`rights.commercial`, `rights.train` and `rights.redistribute`.

`Decision` has no field for purpose, so the caller supplies it. A purpose field would let the gate check
it against what the reviewer approved.

## Code graph (issue #8)

Retrieval uses the published `GraphQueries` interface, read only and at one commit. A graph for another
commit is refused. Text comes from the Git object store, because graph nodes carry positions and no text.

Memory uses the same graph. `symbolDigests` turns its positions into digests, so a lesson notices changed code.
Both were run once against the real StudioOS graph: 300 of 300 sampled symbols gave a digest.

## Evaluation cases (issue #5)

Retrieval needs frozen cases with a question, the expected source spans, whether abstention is the right
answer, and a declared split. Sealed cases should reach the scorer only, never the index or the memory.

Memory refuses every lesson until the scorer supplies a holdout file made with `holdoutFile`. Each case should
list its fix commit and issue as keys, and its text. The file holds hashes and
sketches, and no text. Its format is `holdout/3`. The scorer makes it, and only the file travels: memory never sees a case.

Better, the keeper of the set keeps that file too and runs `holdoutPort` (`src/memory/holdout-port.ts`). It needs:

| Field | From |
|---|---|
| `guard` | `new HoldoutGuard(holdoutFile(cases, salt))` on the private side |
| `scope` | `packCommitment`, `split` and `revision` of the published manifest, the digest of the evaluation policy, and the candidate's commit or model |
| `reviewer`, `sign` | A principal with the review role, and `attest` with the purpose `review` |

Memory gives `boundGuard` the same scope and the number of published cases. The transport between the two is the host's choice.

## Identity and authority (issue #4)

Use `signedMemory`: it wires all of this. `Trust` has two fields that a hand-written one must now also have, `mayUse` for rights and
`independent` for controllers. It is asked about whoever reviews and about whoever admits. Leaving either out refuses every lesson.

`signedTrust` in `src/memory/signed.ts` uses four things from `security/`: `isAuthentic`, `mayDecide`, `signatureRefusal` and the
directory. All exist since [PR 56](https://github.com/AxalNetwork/model/pull/56), and the policy allows `memory.*`, `research.read`
and `rights.store`, `rights.index` and `rights.retrieve`. It denies training, commercial use and redistribution.

The engine does not store reviews, so whoever collects a review also hands its signature to `ReviewProofs.put`.
`planResearch` takes the engine's `isAuthentic` in the same way.

## Local models (issue #11)

`gatewayEmbedder` and `gatewayReranker` from `src/inference` fit `Embedder` and `Reranker` here. Vectors are kept under the
name and digest of the model, so new weights never meet old vectors.

`Judge` in `src/retrieval/embed.ts` has no counterpart there yet. It needs a model that returns one number between 0 and 1 for a question and a
passage, and a measured limit. [RETRIEVAL](RETRIEVAL.md#a-local-model-that-judges) says what it can and cannot decide.

## Budget (issue #12)

`Meter` holds one research run within its slices. The task ledger should reserve `plan.total` before the run and
settle `spent` afterwards. `unresolved` counts charges that never came back, and they are already included in full.

# What other sessions can use from here

For the questions of #93 and the rehearsal of #141. Everything is exported by `src/retrieval/index.ts`.

| Export | Use | Holds |
|---|---|---|
| `new EvidenceStore(path, { readOnly: true })` | Open an index that exists | Writes nothing |
| `ask(question, options)` | Quotes without a model, or a `reason` for a refusal | Rights are read before the search and again before the answer leaves |
| `askParts(question, options)` | Asks each part of a question on its own. `answered`, `partial` or `abstained`, and `open` names each part without an answer | Checks each part's evidence scope and rechecks every result before release. Off unless a host calls it |
| `write(question, { ...options, writer })` | Lets a local model write claims, and checks each | Everything shown is read again under current rights at the end |
| `checkAnswer(question, claims, options)` | Checks claims from elsewhere: `verified`, `partial` or `refused`, with a reason for each claim that is dropped | Keep only `kept`. `dropped[].text` is the refused claim, so do not repeat it |
| `judge(claim, quote, question)` | One claim against one quotation, without rights | Not enough for an answer. Reasons a caller may meet: `only_in_a_name`, `only_in_a_message` and `only_in_disabled_code` say that the words stand in code but state nothing |
| `conflictBetween(question, a, b)` | Whether two passages say different things about what is asked, amount by amount | Rules, no model. It shows both sides and never picks one. 10 of 23 real disagreements of the published sets are shown, and 4 pairs that agree |
| `askedTwin(question, a, b)` | Which of two alike passages about different subjects the question names, or none | Not a verdict on either |

An `askParts` result includes the original question and the unmodified text of each part. Each part's `scope` contains its half-open offsets into that question (UTF-16), resolved or explicit entities, reporting periods, metric, currencies, stage and reference status. The `question` on a part is its search query and may repeat an antecedent or an inherited constraint. When a reference is ambiguous, ask for clarification using the original span. `open` also reports an unverified scope, overflow beyond the part budget or cancellation. Preserve ordinary conflict evidence and refusal reasons in the individual part results.

Use `node --import ./test/support/offline.ts src/retrieval/test/multipart-evidence.ts` for the synthetic scope cases and add `--public` for the paired venture replay. All arms use the same adjacent published pairs and there are no model calls. The JSON includes the pair IDs, fact coverage, wrong quotations, wrong part assignments, abstentions and p95. Use the same fixture and corpus on the baseline and candidate. The published fixtures support the integration replay for #141. Use a separate unseen evaluation before changing any host default.


- `now` and `ledger` in the options are functions. They are called again at every check, so pass live ones and not stored values.
- Refusals: `needs_live_observation`, `conflicting_evidence`, `weak_evidence`, `insufficient_authorized_evidence`, `outdated_evidence`,
  `unapproved_evidence`, `evidence_withdrawn`, `revocation_state_unavailable`, `question_too_vague`. A refusal for lack of rights never says that something is hidden.
- With a code graph, give `graph` and `commit`. The graph of another commit is refused.
- `checkAnswer` is strict about people, places, times, amounts, units and conditions. A claim should keep the words of its passage. True claims in free
  wording are refused as well.
