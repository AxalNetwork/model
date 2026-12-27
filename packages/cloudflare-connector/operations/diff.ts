import type { Binding, Json, WorkerState } from './contract.ts';
import { version } from './state.ts';

export type ConfigurationChange = {
  what: 'version' | 'binding' | 'route' | 'queue' | 'storage'; name: string; change: 'added' | 'removed' | 'changed'; before: Json; after: Json;
  /** What a reviewer should think about. It is a question and no finding. */
  notes: string[];
};
const same = (a: Json | undefined, b: Json | undefined): boolean => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const sorted = (v: Json | undefined): Json => (v === undefined ? null : v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
const DATA = new Set<Binding['type']>(['d1', 'kv', 'r2', 'queue']);

/** What a reader wants to know about two configurations: one line for each thing, named, in a fixed order. */
export function configurationDiff(before: WorkerState, after: WorkerState): ConfigurationChange[] {
  const out: ConfigurationChange[] = [];
  const compare = (what: ConfigurationChange['what'], a: Record<string, Json>, b: Record<string, Json>, notes: (x: Json | undefined, y: Json | undefined) => string[]): void => {
    for (const name of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      const x = Object.hasOwn(a, name) ? a[name] : undefined; const y = Object.hasOwn(b, name) ? b[name] : undefined;
      if (!same(x, y) || (x === undefined) !== (y === undefined)) out.push({ what, name, change: x === undefined ? 'added' : y === undefined ? 'removed' : 'changed', before: x ?? null, after: y ?? null, notes: notes(x, y) });
    }
  };
  const serving = (s: WorkerState): Record<string, Json> => Object.fromEntries(s.live.filter((l) => l.percentage > 0).map((l) => [l.artifact.digest, l.percentage]));
  compare('version', serving(before), serving(after), () => []);
  // Bindings belong to a version. While traffic is split there is no single set of them.
  const bindings = (s: WorkerState): Record<string, Json> => { const live = s.live.filter((l) => l.percentage > 0); return live.length === 1 && live[0] ? { ...version(s, live[0].artifact.digest)?.bindings } as Record<string, Json> : {}; };
  compare('binding', bindings(before), bindings(after), (x, y) => { const [a, b] = [x, y] as unknown as [Binding | undefined, Binding | undefined]; return a && !b ? ['CODE_MAY_STILL_USE_IT'] : a && b && (DATA.has(a.type) || DATA.has(b.type)) ? ['OTHER_DATA_BEHIND_THE_SAME_NAME'] : []; });
  const names = (list: string[]): Record<string, Json> => Object.fromEntries(list.map((n) => [n, true]));
  compare('route', names(before.routes), names(after.routes), (_x, y) => (y === undefined ? ['THIS_ADDRESS_LOSES_THE_WORKER'] : []));
  compare('queue', before.queues as unknown as Record<string, Json>, after.queues as unknown as Record<string, Json>, (x, y) => {
    const [a, b] = [x, y] as unknown as [WorkerState['queues'][string] | undefined, WorkerState['queues'][string] | undefined];
    return !b ? ['MESSAGES_WAIT_WITHOUT_A_CONSUMER'] : [...(b.deadLetterQueue === null ? ['FAILED_MESSAGES_ARE_DELETED'] : []), ...(a && b.maxRetries < a.maxRetries ? ['FEWER_RETRIES'] : [])];
  });
  compare('storage', names(before.storage), names(after.storage), (x) => (x === undefined ? ['STAYS_AFTER_A_RECOVERY'] : []));
  return out;
}
