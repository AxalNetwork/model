/** What a small model has to carry, and what one call costs. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Connector } from '../index.ts';
import { ConnectorWorld, registry } from '../testing/world.ts';
import { costs, costTable, questionsOf, readLabels, taskTable } from '../tools/small-model-bench.ts';
import { callTool, toolsOf } from './tools.ts';

test('the comparison in the guide is the one of this version', async () => {
  const labels = readLabels(), { standing, exact } = questionsOf(labels), rows = await costs(labels);
  assert.deepEqual([standing.length, exact], [76, 6], 'docs/mcp.md names these numbers');
  const guide = readFileSync(new URL('../docs/mcp.md', import.meta.url), 'utf8');
  assert.ok(guide.includes(costTable(rows)), `docs/mcp.md needs this table:\n${costTable(rows)}`);
  assert.ok(guide.includes(taskTable()), `docs/mcp.md needs this table:\n${taskTable()}`);
  assert.ok(rows.every((r) => r.covered === 1), 'whoever follows the pages sees every tool');
});

test('a call looks at the one tool that it names, and a task profile only at its own', async () => {
  const w = new ConnectorWorld(), { connector } = w.connect(), looked: number[] = [];
  const counted: Connector = { ...connector, discover: (wanted = () => true) => { looked.push(registry.operations.filter((o) => wanted(o.id)).length); return connector.discover(wanted); } };
  assert.equal((await callTool(counted, 'cloudflare_workers_list', { target: 'main' }))?.ok, true);
  assert.deepEqual(looked, [1]);
  assert.equal(toolsOf(counted, { tools: ['cloudflare_workers_list', 'cloudflare_kv_list'] }).length, 3);
  assert.deepEqual(looked, [1, 2]);
  // One look before and one after the check of the credential.
  assert.equal(await callTool(counted, 'cloudflare_no_such', {}), null);
  assert.deepEqual(looked, [1, 2, 0, 0]);
  for (const name of [['cloudflare_workers_list'], { toString: () => 'cloudflare_workers_list' }, undefined, null]) assert.equal(await callTool(connector, name, { target: 'main' }), null);
});

test('a wrapper that shows everything it has gives nothing away', async () => {
  const w = new ConnectorWorld(), { connector } = w.connect(), wrapped: Connector = { ...connector, discover: () => connector.discover() };
  assert.deepEqual(toolsOf(wrapped, { tools: ['cloudflare_kv_list'] }).map((t) => t.name), ['cloudflare_targets', 'cloudflare_kv_list']);
  assert.equal(await callTool(wrapped, 'cloudflare_no_such', {}), null);
  assert.equal(await callTool(wrapped, 'cloudflare_workers_list', { target: 'main' }, { tools: ['cloudflare_kv_list'] }), null);
  const kv = await callTool(wrapped, 'cloudflare_kv_list', { target: 'main' });
  assert.ok(kv?.ok && w.mock.sent.every((s) => s.path.includes('/storage/kv/')), 'the named tool runs, and no other');
});
