/** Started by `crash.test.ts`. Does one paid tool call and kills its own process at the named point. */
import { ManualClock, openDatabase } from '#shared';
import { paidWorld, type CrashPoint } from './paid-world.ts';

const [path = '', point = '', toolId = ''] = process.argv.slice(2);
const die = (): never => { process.kill(process.pid, 'SIGKILL'); throw new Error('unreachable'); };
const { t, budget } = paidWorld((clock) => openDatabase(path, { clock }), new ManualClock('2026-12-24T12:00:00.000Z'));
const at = (p: CrashPoint): void => { if (point === p) die(); };

const { engine } = t.world;
const authorize = engine.authorize.bind(engine);
engine.authorize = (signed) => { const verdict = authorize(signed); at('authorized'); return verdict; };
const settle = budget.settle.bind(budget);
budget.settle = (key, billed) => { settle(key, billed); at('settling'); };
t.server.behaviour = (request) => { at(request.method === 'tools/list' ? 'listing' : 'sent'); return null; };
const answer = await t.broker.call(t.call(toolId, { key: 'crash:0001' }));
if (!answer.ok) throw new Error(answer.code);
at('answered');
