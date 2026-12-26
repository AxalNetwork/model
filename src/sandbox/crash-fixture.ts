/** Started by a test. Runs an endless job and is then killed, so that the test can recover what it leaves. */
import { join } from 'node:path';
import { ManualClock } from '#shared';
import { START, World } from '../../security/testing.ts';
import { fileDatabase, SandboxWorld } from './testing.ts';

const root = process.argv[2] ?? '';
const w = await SandboxWorld.isolated({ root, world: new World({ db: fileDatabase(join(root, 'state.db'), new ManualClock(START)) }) });
void w.job("process.on('SIGTERM', () => {}); for (;;);");
const timer = setInterval(() => {
  const row = w.world.db.get('SELECT id, host_id FROM sandbox_workspaces WHERE host_id IS NOT NULL');
  if (row) { clearInterval(timer); setTimeout(() => console.log(JSON.stringify([row['id'], row['host_id']])), 500); }
}, 10);
