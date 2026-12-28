# 0008 · Rules for `main`

**State:** proposed, needs the project owner · 27 December 2026 · Issue #90

Only the project owner can accept and apply this. No engineering session changes a setting. Today no rule is in force:
[evidence](../../fixtures/main-policy/2026-12-27.json) of 27 December 2026.

## Question

Shall `main` get the ruleset of step 1 now, and the one of step 2 as soon as a second person can review?

## What we saw

GitHub does not let anybody approve their own pull request. On 27 December 2026 all 68 pull requests came from one account.
With a required approval that account could merge nothing. Who else has write access could not be read, so the owner must
say who the second person is. A second account of the same person would satisfy GitHub, but it is not independent.

## Decision

Two steps, so that nobody is locked out.

| Rule | Step 1, now | Step 2, with a second person |
| --- | --- | --- |
| Changes only through a pull request | yes | yes |
| `Check (Node 22.24.0)` and `Check (Node 24.24.0)` pass, reported by GitHub Actions (app 15368) | yes | yes |
| No force push, no deletion | yes | yes |
| Nobody on the bypass list | yes | yes |
| One approval | no | yes |
| A new commit ends older approvals | no | yes |
| Somebody other than the last person who pushed approves | no | yes |
| `npm run main-policy` says | `missing`, only the three approval rules | `verified` |

The exact rules, in the form that GitHub imports: [step 1](../../fixtures/main-policy/ruleset-1-no-second-person.json) and
[step 2](../../fixtures/main-policy/ruleset-2-with-reviewer.json). A test compares both files with the workflow.

**Rejected:** a merge queue (the workflow does not run for one, so every merge would wait for ever), signed commits, and
"branch must be up to date" (each merge would restart CI of every open pull request). Without the last one, two pull requests
that pass alone can break `main` together. The run on `main` shows that afterwards.

## Apply

1. Save and compare the state before, as in [Rules for `main`](../operations/main-policy.md).
2. GitHub → repository settings → Rules → Rulesets → New ruleset → Import a ruleset. Choose the file of step 1. Create it.
3. Test on a pull request that nobody needs: GitHub must refuse to merge while a check runs, and must allow it afterwards.
4. Save and compare the state after. Attach both to #90.
5. Later, for step 2: give the second person write access first. Then change the three approval settings in the same ruleset
   and test that your own pull request waits for the other person.

## If something goes wrong

- **Nobody can merge.** An administrator of the repository sets the ruleset to "Disabled" under Settings → Rules. The
  bypass list stays empty on purpose: disabling leaves a trace for everybody, a silent bypass does not. Fix it, set it to
  "Active", and compare again.
- **The second person is away.** Go back to step 1 in the open and write it on #90. Do not add a bypass and do not lend
  accounts.
- **Undo everything.** Delete the ruleset. `main` is then as open as today. No commit is lost.

## When a Node version changes

The check names hold the version, so a new version renames the check, and the old required name never reports again.

1. The pull request changes the workflow. It cannot merge yet, because the old name is still required.
2. The owner replaces the old name in the ruleset with the new one. The new check already ran on the pull request.
3. Merge at once. Until then other open pull requests wait, because they still report the old name. Afterwards they take
   over `main` and report the new one.
4. Compare. `CHECK_RENAMED` or `CHECK_NEVER_REPORTED` means that a step is missing.
