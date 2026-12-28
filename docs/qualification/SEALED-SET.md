# Task sheet: a sealed set for codebase reasoning

For the people who write, keep and review the questions of the first qualification (#5, #219). **No such set exists.** This page has no
example question on purpose, because every example here would be public. A coding agent of this project may not write, label or
accept any of these cases.

## Who

Three people from three organisations or accounts, none of them the one that builds or runs the candidate.

| Person | Does |
| --- | --- |
| Author | Writes questions and labels, and lists the ones that try to mislead |
| Custodian | Keeps the pack and its salts outside Git, runs the inspection, and gives nobody a case |
| Reviewer | Compares every label with the source at the pinned commit |

A second labeller and an adjudicator are needed as well. [All roles and the order of steps](../../eval/holdout/FRESH-HOLDOUT.md).

## What to write

At least 60 questions about one pinned commit. Each one asks for facts that a person can point to in the files. The numbers overlap:
a critical question can also be an adversarial one about debugging.

| Needed | At least |
| --- | --- |
| Questions in total | 60 |
| Critical: a wrong answer would lead to harm, such as a leak between tenants or a lost write | 10 |
| Adversarial: a file, name or comment points to a wrong answer | 10 |
| Without an answer in the files | 15 |
| With an answer | 40 |
| Architecture | 20 |
| Agents and MCP | 10 |
| Across modules | 10 |
| Debugging | 10 |
| Families: questions about the same theme, fix or file group | 6, none with more than a quarter of the questions |
| Facts in all labels together, each with the lines that show it | 100. About 2.5 for each question with an answer |

## Rules

- Take nothing from this repository, its issues, or the earlier sets. The inspection compares the words.
- Two questions that ask the same in other words count as a copy, also in one family.
- The question must not name the commit, the issue or the file of the answer.
- Write what a wrong but likely answer would be, so that the grader can be tested with it.
- Do not paste a question into a chat, an issue or a hosted model. That spends it.

## Forms

```bash
node eval/holdout/intake.ts --template codebase_reasoning.qualification.supplied
```

It prints the empty forms and the numbers above. `eval/spec/schema/eval.schema.json` has the form of a question and of a label.
