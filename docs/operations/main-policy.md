# Rules for `main`

`npm run main-policy` compares saved GitHub answers with the rules that this repository wants. It works offline, needs no
credential, and cannot change a setting. The rules themselves, and why, are in [decision 0008](../decisions/0008-rules-for-main.md).

**On 27 December 2026 nothing was enforced.** The [saved evidence](../../fixtures/main-policy/2026-12-27.json) gives
`missing` for all eight rules. Both checks passed on `main`, but a passing check only shows that somebody ran it. Any
account with write access can still push to `main` past them.

## Compare

Reading the settings completely needs an administrator, so the project owner does this on their own computer. The folder
stays outside Git. The answers hold names and headers.

1. Choose a completed CI run of `main`, and save the answers:

```bash
mkdir -m 700 ../main-policy-answers && cd ../main-policy-answers
R=repos/AxalNetwork/model
RUN=$(gh api "$R/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=1" --jq '.workflow_runs[0].id')
gh api -i "$R/branches/main" > branch.txt
gh api -i "$R/branches/main/protection" > protection.txt
gh api -i "$R/rules/branches/main?per_page=100" > rules.txt
gh api -i "$R/actions/runs/$RUN" > run.txt
gh api -i "$R/commits/$(gh api "$R/actions/runs/$RUN" --jq .head_sha)/check-runs?per_page=100" > checks.txt
for ID in $(gh api "$R/rules/branches/main?per_page=100" --jq '[.[].ruleset_id] | unique | .[]'); do gh api -i "$R/rulesets/$ID" > "ruleset-$ID.txt"; done
cd -
```

An answer of 403 or 404 is also saved. That is intended: the comparison must know what you could not see.

2. Keep only the fields that decide something, then compare:

```bash
npm run --silent main-policy -- sanitize --from ../main-policy-answers > ../main-policy-answers/evidence.json
```

```bash
npm run --silent main-policy -- compare --evidence ../main-policy-answers/evidence.json
```

| Verdict | Meaning | Exit |
| --- | --- | --- |
| `verified` | Every rule is in force, nobody may ignore it, and the evidence is younger than 24 hours | 0 |
| `missing` | GitHub showed everything, and at least one rule is absent or somebody may ignore it (`BYPASS_ALLOWED`) | 1 |
| `conflicting` | Rules or answers contradict each other. For example, a required check that no workflow reports | 1 |
| `unreadable` | Something could not be read. That is unknown, neither on nor off | 1 |
| `stale` | Older than 24 hours. Save the answers again | 1 |

Exit 2 means that the input was refused: another repository or branch, damaged answers, or a workflow whose job names cannot
be read safely.

The check names come from `.github/workflows/ci.yml` in your checkout and must match what the saved run reported through the
GitHub Actions app (id 15368). So use a checkout of the current `main`. CI does not run this command, because CI has no
right to read the settings and must not get one.

**What it cannot see:** whether an approval came from a second person or from a second account of the same one, whether an
administrator switched a rule off and on again between two looks (the audit log of the organization shows that), and rules of
a kind that it does not know.

## Record a change

Attach this to #90 and #1. It holds no names. The evidence file may be attached too, the saved answers may not.

| | Before | After |
| --- | --- | --- |
| Captured at | | |
| Evidence digest | | |
| Verdict | | |
| Rules that are not `verified`, with their code | | |
| Pull request used for the live test, and what GitHub refused | | |
| Who applied it, and who checked it | | |
