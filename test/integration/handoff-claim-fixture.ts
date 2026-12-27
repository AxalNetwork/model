/** Started by a test. Claims the handoff of one packet, says so, and never gets an answer from its mock publisher. */
import { ManualClock, openDatabase } from '#shared';
import { START, World } from '../../security/testing.ts';
import { HandoffWorld } from '../../src/github/handoff/testing.ts';

const clock = new ManualClock(START);
const w = new HandoffWorld(new World({ clock, db: openDatabase(process.argv[2] ?? '', { clock }) }));
const bundle = await w.prepared();
w.drafts.before = () => new Promise<void>(() => { console.log('claimed'); setInterval(() => {}, 1000); });
await w.publish(bundle, w.approve(bundle.packet));
