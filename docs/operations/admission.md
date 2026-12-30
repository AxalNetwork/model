# From evidence to a model that may be used

`ModelAdmission` in `src/operations/admission.ts` is the only way for a host to fill the model registry of the gateway from
real evidence (#139). It is off unless the host passes `enabled: true`. No program in this repository does that, and the evidence in Git
(`bench/qualification/readiness.json`) admits nothing.

## Who says what

| Question | Who answers | Where it is checked |
| --- | --- | --- |
| Which files may run on this host? | A person, with a signed `model.pin` decision | `ModelPins.current()`: signature, role, policy version, expiry, revocation, and the digest on disk |
| What was measured? | The benchmark, as a `ResultRef` | `readiness` of `bench/qualification` |
| Was the result reviewed? | A signed review by somebody with another controller than the producer | `authorityRefusal` of `bench/qualification`, with the directory of the operator |
| May the model do this work here? | A signed decision of a person, for this result, kind of work and class of machine | the same |
| Which machine, gates, sealed sets and time count? | The host itself | `ModelAdmission`. What the evidence file claims about them is ignored |
| Were the critical gates approved before the run? | An independent human, via a signed profile approval supplied in `AdmissionOptions.signedGates` | `gateRefusal` on every admission assessment, including signature, timing, profile and revocation |
| Does anything speak against it? | Anybody | The refusals table. It only grows |

A model is admitted only while all of this holds for the same digests. `reviewId` in a `Qualification` is a name and proves nothing.

## How the gateway uses it

Give `admission.registry` to `InferenceGateway`. `register` and `qualify` throw `ADMISSION_ONLY` on it. Each read works out the answer
again from the pin, the signatures and the refusals, so nothing can be out of date, in this process or in another one. The gateway
reads it before the work and once more before the answer counts (#157). Then a withdrawal drops the answer, and the work is billed once.

Nothing positive is stored. After a restart no model is admitted until the host calls `update` with the evidence again.

## What ends an admission

| Event | Effect |
| --- | --- |
| The pin is withdrawn, rolled back or replaced, or the files change | No model, until a pin holds again |
| A signer, a key, a decision or the project is revoked | The next read refuses |
| `withdraw(id)` for a result, a review, a decision or a model digest | Refused for good, also when an older copy of the evidence is loaded |
| A rejection by anybody | That result never counts again. A new run is needed |
| A failed run for the same model, work and class of machine | Every older pass ends, and so does each pass on the same sealed set |
| A restore from a backup | Every pin and every decision about a use must be signed again. The backup cannot know what was refused later |
| Evidence that cannot be read | No model |

A rejection needs no signature, so somebody who can write the evidence file can block a result. That is on purpose: the cost is a new run.

After a stop of the project the person who signs the new pin allows these files again. The older decision about the use then counts again,
unless it was withdrawn too.

## Why is a model not admitted?

`admission.report()` changes nothing. `model` says what is wrong with the pin, and every result lists its reasons.

| Code | What to do |
| --- | --- |
| `ADMISSION_DISABLED` | Nothing, unless the owner decided to serve a model |
| `NO_MODEL`, `NOT_APPROVED`, `REAUTHORIZATION_REQUIRED` as `model` | Ask for a new `model.pin` decision |
| `MODEL_CHANGED`, `MODEL_MISSING` | Compare the files with the pin. Do not pin the new files without a new measurement |
| `MODEL_NOT_PINNED` | The result is about another model than the pin. Measure the pinned one, or pin the measured one |
| `PIN_UNREADABLE` | The files of the model could not be read. Check that they are there and that the host may read them |
| `MODEL_NOT_LOCAL` | Only a model on this machine can be admitted. Correct the setup of the host |
| `TEST_EVIDENCE` | Evidence of a test admits nothing. Load the real evidence |
| `ADMISSION_ONLY` | A program tried to register or qualify a model itself. Use a pin and signed evidence |
| `PIN_OF_ANOTHER_MODEL` | The host is set up for another model than the operator pinned |
| `OTHER_HARDWARE`, `OTHER_RUNTIME`, `OTHER_RIGHTS` | The result was made with something else. Measure this combination |
| `FAILED_ON_THIS_USE`, `REVIEW_REJECTED`, `WITHDRAWN` | A new run, a new review and a new decision |
| `REAUTHORIZATION_REQUIRED` in a result | A new decision about this use, because the state came from a backup |
| Others | See the [qualification guide](../qualification/README.md) |

**To undo everything:** pass `enabled: false` or drop the pin with `rollback`. Both count at the next read. No data has to be changed.

## Every place that fills a registry

Checked at `bea6f99` and at the commits of #146 and #157 that this is built on.

| Place | What it is |
| --- | --- |
| `src/operations/admission.ts` | This boundary |
| `src/inference/test/`, `test/integration/seams.test.ts` | Tests with invented models |
| `eval/regression/workloads/engine.ts` | Synthetic workloads of the regression run |

There is no other one. `ModelRegistry.qualify` itself still trusts its caller, so a new caller outside a test has to go through this
boundary. A test lists the callers and fails when one is added.

## Cost

On the shared machine of this session, with other work running: one read takes 2 ms (p50) with one result, 4 ms with 20 and 24 ms with 200. `update`
takes 2, 22 and 209 ms. One call of the gateway reads the registry a few times.

## Not covered

- One host serves one pinned model at a time. A second one, for example for embeddings, needs pins by role.
- `measure` belongs to the host. If it answers from a cache, changed files are found only when the cache is renewed or the adapter loads them.
- Nothing here was tried with a real model, a real review or a real decision.
