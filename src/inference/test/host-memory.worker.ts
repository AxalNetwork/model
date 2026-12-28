/** Another program on the same computer: claims one model, says how it went, and ends or waits as it is told. */
import { openDatabase, systemClock } from '#shared';
import { HostMemory, SyntheticModel } from '../index.ts';
import { entry } from './support.ts';

const [path, id, bytes, times] = process.argv.slice(2) as [string, string, string, string];
const host = new HostMemory(openDatabase(path, { clock: systemClock }), { hostId: 'test-host', capacityBytes: 100, clock: systemClock });
const e = entry(id, { memory: { peakBytes: Number(bytes), basis: 'projected' } });
process.send!('ready');
process.on('message', () => {
  const got: string[] = [];
  for (let i = 0; i < Number(times); i++) {
    const t = host.claim(e, new SyntheticModel(e, () => ''));
    // Never more than the capacity, seen from here while others claim and release.
    if (host.usedBytes() > 100) got.push('OVER');
    if (typeof t === 'string') got.push(t); else { got.push('claimed'); if (Number(times) > 1) t.release(); }
  }
  process.send!(got);
});
