/**
 * node eval/connector/run.ts --client claude-code|codex|local --grant full|reduced
 *     The protocol run: a script that knows the right calls speaks the client's MCP dialect. It measures no model.
 * node eval/connector/run.ts --print <caseId>
 *     System text and question of one case, for a client that somebody approved. It never prints a label.
 */
import { parseArgs } from 'node:util';
import { DIALECTS, labelBrain, mcpClient, publicCases, report, runCases, SYSTEM, type Dialect } from './index.ts';

const { values: v } = parseArgs({ options: { client: { type: 'string' }, grant: { type: 'string', default: 'reduced' }, print: { type: 'string' } } });
const set = publicCases();
const one = set.prompts.find((p) => p.caseId === v.print);
if (one) console.log(JSON.stringify({ system: SYSTEM, prompt: one.prompt }));
else if (v.client && v.client in DIALECTS && (v.grant === 'full' || v.grant === 'reduced')) {
  const runs = await runCases(set, mcpClient(v.client as Dialect, labelBrain), v.grant);
  const { results, ...summary } = report(set, runs, { measures: 'protocol', client: v.client, grant: v.grant, approvalId: null, identity: { runtime: null, runtimeVersion: null, weightsDigest: null, quantization: null, hardware: null, synthetic: true } });
  console.log(JSON.stringify({ ...summary, wrong: results.filter((r) => !r.right) }, null, 2));
  process.exitCode = results.every((r) => r.right) ? 0 : 1;
} else { console.error('usage: --client claude-code|codex|local [--grant full|reduced], or --print <caseId>'); process.exitCode = 2; }
