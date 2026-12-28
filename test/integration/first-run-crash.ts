/** Started and killed by first-run.test.ts: a run whose model never answers. */
import { FirstRunWorld } from './first-run-world.ts';
const f = new FirstRunWorld([{ hang: true, ignoreAbort: true }]);
const a = await f.ready();
f.state.onChat = () => { console.log(JSON.stringify({ top: f.top, home: f.home, taskId: a.task.id })); };
await f.with((h) => h.run('candidate'));
