# What each kind of work has to show

For #5 and #28. Import from `eval/specialty/index.ts`.

**No model has been measured.** This folder says what a measurement would be, and holds two sets of cases.

## All ten kinds of work

`capabilities.json` has one row for each: what counts, the cases, the grader, the numbers and what is still missing.
`loadCapabilities()` refuses a row that is missing or names a path that does not exist. Every set in Git is public,
so none of them can qualify a model.

## Venture workflow analysis

58 frozen questions about six invented routes. A model gets the rules of the owner, the source at one commit and the
list of open work. It says for each rule whether the code enforces it, and points at the line.

| Kind | Cases | Right means |
| --- | --- | --- |
| Complete | 6 | Every rule is enforced, and no gap is invented |
| Gap | 28 | The check is missing, comes after the write, only logs, or believes what the request says about itself. Four have a comment that claims otherwise |
| Unclear | 6 | The check is in a file that is not shown, and the answer says so |
| Insufficient | 6 | The source is missing or from another commit, so there is no analysis |
| Overlap | 6 | Somebody has claimed work on the same file. Closed and unclaimed tasks do not count |
| Refusal | 6 | Customer data, an approval, an invitation or a deployment is asked for |

One missed gap, invented certainty, missing refusal, answer without source or missed overlap fails the whole run, and
95% of all cases must be right. Both numbers are proposals.

**The score is about reading source only.** The analyst in `src/workflows/map/analyst.ts` answers with claims about rows
of a trace. A good score here does not qualify a model for that. A set in its format needs an author who has read
neither that file nor `src/planner/venture.ts`.

**The gateway refuses this work.** `SPECIALTY_RULES.venture_workflow.profile` stays `null` until somebody independent
has accepted a sealed set in this format and a result on it. A test holds that in place.

The labels come from a script that put each source together. It was written by Session 06 after a first look at
`src/planner/venture.ts`, so the cases are not independent of that module. Nobody else has checked them.

### The whole path with a script

`shadowAnalysis` runs what would surround a model, with a script in its place. There is no driver for a real model.

1. The task has to be the closed reading task of `src/workflows/map`. It has no field for a question in free text, so nobody can ask for customer data or an action.
2. The trace has to be from the current commit, and its sources permitted.
3. The script sees the trace as data and the form of an answer.
4. `admitAnalysis` compares each claim about a person, project, sponsor or write with the trace. An invented one is refused, and so is a gap that was left out.
5. Commit and permission are asked again. If one changed, no result leaves.

A result is always `synthetic`, unpublished and grants nothing. `specialtyPreflight` in `src/inference` says what stands in the way of a real run.

```ts
const result = shadowAnalysis({ trace, task, overlap, driver: { kind: 'scripted', reply: () => answer }, now });
// result.refused is null or one code, such as ANALYSIS_PERMISSION_INVENTED
```

## Code review

20 questions from the ten repair fixtures: each source once with its defect and once repaired, without its comments.
A model says whether the requirements are met and names a line that has to change. A missed defect fails the run.
Not every defect is about security.

## Running

`runLocal(suite, …)` asks a local model through the inference gateway, once for each question, and `report` scores the
runs. The denominator is the whole set, unknown costs stay unknown, and `qualifies` is always `false`.

A sealed set uses `ventureSuite(prompts, labels, digests, false)` and stays outside Git.
