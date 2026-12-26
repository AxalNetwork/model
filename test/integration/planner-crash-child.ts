/** Started by `planner-crash.test.ts`. Runs a plan and kills its own process at the named step and moment. */
import { appendFileSync } from 'node:fs';
import { runPlan } from '../../src/planner/index.ts';
import { approvedPlan, harness, SyntheticExecutor } from '../../src/planner/testing.ts';

const [path = '', log = '', at = ''] = process.argv.slice(2);
const die = (moment: string): void => { if (moment === at) process.kill(process.pid, 'SIGKILL'); };
const h = harness({}, path);
const plan = approvedPlan(h);
const executor = new SyntheticExecutor(h, plan);
let key = '';
const submit = h.engine.submit.bind(h.engine);
h.engine.submit = (input) => { const done = submit(input); die(`${key} submitted`); return done; };
await runPlan(h.engine, plan.id, {
  async execute(step, lease) {
    ({ key } = step);
    appendFileSync(log, `${key}:${lease.attempt}:${lease.fence}\n`); // the work begins, and it survives this process
    die(`${key} working`);
    const result = await executor.execute(step, lease);
    die(`${key} finished`);
    return result;
  },
}, { ttlMs: 60_000, runId: 'run-1' });
