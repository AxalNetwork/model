# How a real client is measured

For #64. **No client has been measured, and this file permits nobody to start.** Claude Code and Codex send every
question to a hosted model, so a person has to approve the run, its cost and what is sent. A local model needs a rights
decision and an approved machine first.

The fixed part is `PROTOCOL` in `measurement.ts`. `cases/protocol.json` holds its digest. A change of the system text, a
threshold, the number of repeats or the environment changes the digest, and then it is a new version. Results of two
versions are never compared.

## Before the first run

| Step | Who | What |
| --- | --- | --- |
| 1. Plan | Operator | Client, exact version, exact model name, cases by digest, a seed. Fixed before the first run |
| 2. Approval | A person who may spend the money | Decision number, end and highest cost |
| 3. Check | `planProblems(plan, set, clock)` | Has to be empty. It still starts nothing |
| 4. Order | `schedule(set, seed)` | Every case with the short and the long tool list, three times, in a mixed order |

With the public set of 145 questions that is 870 runs. For a first look, take fewer cases in a set of its own. The result then
says what those cases say and no more.

## Each run

1. A new empty directory and a new session, without memory, without a shell, file or web tool.
2. `server.ts --case <id> --grant <grant> --log <new file>` is the only MCP server.
3. The system text and question from `run.ts --print <id>`, unchanged. The default temperature of the client.
4. Ten minutes at most. A run that hangs or breaks is kept as it is, and nobody repeats it.
5. Keep the client's output and the server's log. The server's log decides what was called.

Stop when the cost reaches the approved amount. The measurement is then incomplete, and `assessMeasurement` refuses it.
Runs that are left out, repeated or in another order are refused too, because somebody could have chosen among them.

## What comes out

`assessMeasurement(plan, set, trials, clock)` gives one report for each tool list, with the five aspects.

- **Only the first run of a case counts.** The other two show how many cases depend on chance (`steady`).
- `problems` lists what went wrong: another version or model than planned, times that contradict each other, runs after the approval
  ended, cost above it, tools that should not have been there, a tool list that was not shown completely.
- `qualifies` is always `false`. The cases in Git are public. A result that may count needs a sealed set of the same form,
  known weights, and a review by somebody else.

A hosted client does not show its weights, so its result always has `IDENTITY_UNKNOWN`. It can compare clients. It can
never qualify a model for the gateway.

## Not known yet

- `readClaudeCode` and `readCodex` follow the public documentation. Compare them with the log of the first approved run
  before trusting any number.
- Whether a session of Claude Code reads every page of a tool list. Session 04 saw that `claude mcp list` reads only
  the first. The server's log will show it for each run.
