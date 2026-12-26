# Qualification of the posture checks (#35)

**Status: not started.** Three sets of cases are in this repository. A model session wrote each of them, and their
labels are public. They are regression tests. The gate of the issue needs people who label new cases on their own.

## Roles

| Role | Who | Must not |
| --- | --- | --- |
| Author of the checks | S05 | write, see or label a case before the score is published |
| Two graders | people who did not write the checks | open `checks.ts`, `expressions.ts` or the earlier sets before the seal |
| Witness | somebody who can read issue #35 | be one of the graders |

## Steps

1. The graders read [`contract.ts`](../posture/contract.ts), [`controls.ts`](../posture/controls.ts) and
   [`base-3.json`](../posture/cases/base-3.json). `says` in the catalogue is the definition.
2. They write new cases outside this repository: at least 100 with a violation, 60 without, and 40 critical
   violations. Include WAF, Access, TLS, DNS, API and Worker cases, unread and partly read sections, and refused
   permissions.
3. Each grader labels every case alone. Where the two labels differ, they add a `ruling`. A case without one is
   left out, and the report counts it.
4. Seal the package, and publish only the digest and the commit of the checks on #35:

   ```sh
   node packages/cloudflare-connector/testing/posture-qualify.ts seal <package.json>
   ```

5. Only then run the checks, once, at that commit:

   ```sh
   node packages/cloudflare-connector/testing/posture-qualify.ts score <package.json> <digest>
   ```

6. Publish the whole output, whatever it says. It has case ids and no cases. A second run after a fix is a regression
   test, and the next qualification needs new cases.

The package has the form `QualificationPackage` in
[`posture-qualify.ts`](../testing/posture-qualify.ts).

## Result

| Field | Meaning |
| --- | --- |
| `gateMet` | recall at least 95%, every critical violation found, at most 5% false alarms, no "safe" for something unread, and enough cases |
| `notIndependent` | reasons why the score is no independent grade: a model as grader, a grader who saw the checks or earlier sets, one label only, labels after the seal |
| `leftOut` | cases without agreement |

`gateMet` with an empty `notIndependent` is necessary and not sufficient. The script believes what the package says
about its graders. A person who can check their identity records the verdict on #35.

| Refusal | When | What to do |
| --- | --- | --- |
| `SEAL_BROKEN` | The package changed after its digest was published | Find the published package. Never seal again after a run |
| `PACKAGE_INVALID` | Two cases with one id, an unknown control, a label of a stranger | Correct it before the seal |
