/**
 * An application in another repository that uses the installed package. It runs on the synthetic host
 * of the test kit. To go live, replace `syntheticHost` with your own ports; see docs/packaging.md.
 */
import { functionTools, localSystemRule, readInventory, runFunctionCall, type Answer, type Rendering } from '@axalnetwork/cloudflare-connector';
import { behaviour, syntheticHost, syntheticRendering } from '@axalnetwork/cloudflare-connector/testing';

const { connector, authorization } = syntheticHost();

// 1. As a library: typed answers, and an error is a value with a code.
const workers: Answer = await connector.invoke('workers.list', { target: 'main' });
if (!workers.ok) throw new Error(workers.code);

// 2. As tools of a local model with an OpenAI-style interface. The loop and the model are yours.
const rendering: Rendering = syntheticRendering;
const system = localSystemRule(rendering);
const tools = functionTools(connector);
const reply = await runFunctionCall(connector, { name: 'cloudflare_zones_list', arguments: '{"target":"main"}' }, { rendering });

// 3. As a graph of everything that the project may see.
const inventory = await readInventory(connector);

authorization.active = false;
const after = await connector.invoke('workers.list', { target: 'main' });

console.log(JSON.stringify({
  workers: workers.data.items.map((w) => w['name']), tools: tools.length, system: system.length > 0, reply: reply.content.split('\n').length,
  nodes: inventory.nodes.length, complete: inventory.complete, after: after.ok ? 'OK' : after.code, behaviour: await behaviour(),
}));
