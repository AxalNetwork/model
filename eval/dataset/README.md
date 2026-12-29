# Check a proposed training set

**Nothing here trains a model, and no training is approved.** `checkTrainingSet` reads a set of examples and says what stands
against it. No finding means `nothing_found`, and never "allowed". What else has to be true is in
[CAPABILITY-GAPS.md](../../docs/qualification/CAPABILITY-GAPS.md).

| Question | What refuses |
| --- | --- |
| May we train on the source? | No current decision for the use `training` of exactly this revision. Reading or indexing is another use. |
| May we train on what another model wrote? | No such decision for `teacherKey(digest)` of that model. |
| Is the example in an evaluation? | A guard of a sealed set finds it (`sealedOverlaps`), or it repeats a text of this repository, where the public cases are. |
| Is validation independent? | One family, or a close copy, in both splits. |
| Are tool calls real? | An unknown tool, a tool that changes something, arguments that do not fit, or a result that no tool returned. |
| Is anything private in it? | The scan for secrets and private references. |

- **Run it where the sealed set lives.** The report gives only the number of sealed overlaps. Somebody who may ask again and again
  with single examples could still find out what is sealed.
- **`rightsUntil`** is the end of the first decision. Check again after it, and before any use.
- **`restingOnWithdrawn`** lists the examples and set versions that a withdrawal touches. A model trained on one of them is
  touched too, so whoever trains has to record the digest of the set with the model.
- `sources` of the report fits `adaptationBlockers` in `bench/qualification`.

**Not checked:** whether an answer is right, and whether a retelling in other words repeats a sealed case. A person has to read the set.
Two examples that are close to each other inside one split are not reported unless they are the same.
