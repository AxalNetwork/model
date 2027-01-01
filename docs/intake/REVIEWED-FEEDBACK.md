# Reviewed feedback and research comparison

Engineering memory uses the signed lesson admission path in `src/memory`. It keeps accepted fixes and bounded rejected approaches with their exact test receipts, original evidence and independent review. Lesson lookup checks live authority and applicability again at release, including a withdrawal, controller change or rights expiry during the lookup.

Venture feedback uses a project-scoped `FeedbackStore` opened on a private file. The host supplies the same project identities and signed review authority used by memory, plus current consent and rights checks. The host also supplies checkpoints from outside any database being restored. Each immutable event has a stable observation origin and sequence and pins its producer, proposal revision, accepted review, and a digest of the reviewer's controller. The proposal pins the task, goal, decision packet, output, evidence revisions and digests, model, prompt, tools, policy, permissions, consent and pre-exposure features. Store opaque references and reason codes in the ledger. Keep the corresponding content under its original access controls.

## Read and correct a history

1. Register a proposal under a distinct attempt ID for each output revision. Capture the eligible exposure cohort and optional position only with current consent. Use the unknown or selected-only value for an incomplete denominator.
2. Append signed, independently reviewed quality labels and actual outcomes separately. An acceptance is a review result. Outcomes need their own observation, evidence, and observation time. An outcome may arrive after the planned window. Censored follow-up, pending and unknown observations remain explicit.
3. Bind a correction to the exact prior event digest. A different controller reviews it. A contradictory review without a replacement remains visible as a disagreement. Retiring a replacement's proof keeps the earlier assertion retired.
4. Ask for the historical cutoff when reviewing a trajectory. Late observations and reviews cannot appear before the cutoff. Current rights and consent still govern that view. An explicit withdrawal hides every cutoff. A source rights withdrawal hides the affected proposal or specific label.
5. Check the feedback and withdrawal heads after a restore and replay authorized missing events before admitting reads. A checksum mismatch, stale checkpoint, missing independent proof, or unknown rights holds the affected work. Each file accepts at most 10,000 events and reserves a slot to close every open attempt. Each attempt accepts at most 100 events plus its withdrawal. At the file limit, retain a verified archive privately and open a fresh scope with the current source withdrawal authority. Keep prior scope heads for old backups. Recheck every archive's access and disposition separately.

The metrics count reviewed quality, exposure denominators, missing outcomes, censored observations, disagreements and feature-version changes. Cohorts below five distinct families are suppressed. A temporal cutoff can compare aggregate feature and coverage counts across windows. Treat those measurements as observational. A selected-only sample does not identify effectiveness across the eligible population.

## Candidate handoff

The candidate manifest contains digests and evidence pins, current feedback and withdrawal heads, split, authorship, and a `grants: nothing` marker. Only explicitly captured, currently permitted, accepted output revisions qualify. The training arm uses quality evidence known before the temporal split. Any family spanning the split and repeated artifact digests are removed from both arms. Position and outcome labels are outside the candidate data. The export accepts messages through an authorized content resolver, checks the exact reviewed artifact digest and validates the resulting `axal.training-set/1` shape. It leaves prompts, answers and tool bodies out of the feedback database.

Pass the exported candidate file to Session 26's existing #255 checker. That checker separately tests source and teacher permissions for training, sealed and public overlap, near copies, and tool provenance. Review acceptance, candidate export permission, and a clean check each answer different operational questions. The handoff grants no training rights.

## Compare one reader with bounded specialists

Run the paired research benchmark on at least 30 separable tasks under equal total budgets and a fixed evidence view. Cold arm searches bypass the retrieval cache. The existing rubric scores support and disagreement. The added paired report groups exact and overlapping copies before counting the evidence bodies shared by both arms and those found only by either arm. Grouping by text can detect reuse even at a different locator. A paraphrased copy still needs provenance review. Each pair reports branch failures, costs, review time and latency separately.

The synthetic quotation replay uses a virtual clock. A measured comparison requires a host-verified receipt for every scored arm. The receipt binds the pinned run, task, model and arm outcome to measured reviewer time. A missing, replayed or mismatched receipt leaves the comparison simulated. The trusted host must independently verify runtime and review provenance before issuing those receipts. Keep one reader unless a measured comparison passes its predeclared gate.

```sh
node --import ./test/support/offline.ts --test --test-reporter=tap \
  src/memory/test/*.test.ts src/research/test/*.test.ts
```

Use a private temporary directory outside a Git checkout. The tests use synthetic sources, outcomes and reviewer identities. The benchmark emits its run digest and aggregate paired metrics in the test log.
