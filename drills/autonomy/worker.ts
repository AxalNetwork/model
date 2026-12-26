/** A run that hangs until its parent kills it. Started by `interruptions.ts`, never on its own. */
import { openDatabase, ManualClock } from '#shared';
import { START } from '../../security/testing.ts';
import { AutonomyHarness, indexOf, ok, taskClass } from '../../src/autonomy/testing.ts';

const [root, database, phase] = process.argv.slice(2) as [string, string, 'build' | 'verify'];
const clock = new ManualClock(START);
let hang = false;
const forever = <T>(at: string): Promise<T> => { process.stdout.write(`${at}\n`); return new Promise<T>(() => { setInterval(() => {}, 1000); }); };
const h: AutonomyHarness = new AutonomyHarness({
  root, clock, db: openDatabase(database, { clock }),
  builder: { build: () => (hang && phase === 'build' ? forever('build') : Promise.resolve({ files: indexOf(h.now.documents), claimed: 'passed', costMicros: 1 })) },
  checker: { verify: () => (hang && phase === 'verify' ? forever('verify') : Promise.resolve([])) },
});
const digest = h.engine.register(taskClass());
// The evidence is synthetic. It only gets the class to the run below.
await h.evidence(digest);
ok(h.activate(h.activation(digest)));
await h.go(h.operation(digest));
h.now.documents = { a: 'new' };
hang = true;
await h.go(h.operation(digest));
