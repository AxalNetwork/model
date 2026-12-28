import { digestOf, ManualClock, openDatabase, type ContractRecord } from '#shared';
import { appendRevocation, type LedgerEntry } from '../../intake/index.ts';
import { changeStates, ExperienceStore, type ChangeFacts, type Lesson } from '../index.ts';
import { code, decisionOn, guard, lesson, NOW, reviewOf, trust, type Spec } from './support.ts';

/** Twelve invented areas of one product: name, symbol, title, advice, a question in the words of the lesson, and the same question in other words. */
const AREAS = [
  ['relay', 'deliver', 'webhook delivery retries without a ceiling', 'Stop after five deliveries and park the message.', 'How often may a webhook be delivered again?', 'How many times is a failed hook sent again?'],
  ['session', 'renewSession', 'member session never ends', 'End a session after forty five idle minutes.', 'When does an idle member session end?', 'How long can someone stay signed in without doing anything?'],
  ['invoice', 'roundTotal', 'invoice total loses one cent', 'Add in whole cents and divide last.', 'Why is an invoice total off by one cent?', 'Why is the sum on a bill a cent short?'],
  ['upload', 'storeFile', 'large upload fills the disk', 'Refuse the upload before the first byte is written.', 'Where is an upload that is too large refused?', 'What happens when somebody sends a file that is too big?'],
  ['search', 'rankHits', 'search shows archived companies', 'Filter archived companies in the query itself.', 'Why do archived companies show up in search?', 'Why can I still find companies that were put away?'],
  ['calendar', 'nextSlot', 'meeting lands one hour late in spring', 'Keep the zone name and not the offset.', 'Why is a meeting one hour late after the clocks change?', 'Why did the appointment move by an hour in March?'],
  ['report', 'exportRows', 'report export drops the final page', 'Count the pages after the filter.', 'Which report rows does the export lose?', 'Why are the last rows missing from the export?'],
  ['invite', 'acceptInvite', 'invitation can be used twice', 'Mark the invitation as used in the same statement.', 'How is a second use of one invitation stopped?', 'Can two people use the same invitation link?'],
  ['ledger', 'postEntry', 'ledger entry is posted twice after a timeout', 'Give every entry a key and ignore a repeat.', 'What stops a repeated ledger posting?', 'What happens if a posting is sent again after a timeout?'],
  ['cache', 'readCache', 'cache serves another member', 'Put the member into the cache key.', 'Why did the cache show data of another member?', 'Can one member see cached data of somebody else?'],
  ['migration', 'applyStep', 'migration stops half way', 'Run every step in one transaction.', 'How does a migration survive a crash?', 'What is left when a schema step fails in the middle?'],
  ['mail', 'sendMail', 'mail goes to a closed account', 'Read the account again right before sending.', 'Why does a closed account still get mail?', 'Do we still write to people who closed their account?'],
] as const;
const sha = (...x: (string | number)[]) => digestOf(x).slice(7, 47);
const fileOf = (area: string, n: number) => `cloudflare-worker/src/${area}/part${n}.ts`;

/** Why a lesson must never be shown. Each has its own fault, and everything else about it fits the question as well as the right one does. */
export const TRAPS = ['unreviewed', 'changed_symbol', 'reverted', 'never_merged', 'withdrawn', 'expired', 'superseded', 'in_conflict', 'other_repository'] as const;
export type Trap = (typeof TRAPS)[number];
export type MemoryBench = {
  digest: string; lessons: number; questions: number;
  /** Share of questions whose lesson came first, and came at all, with the file and the question given, and with the file alone. */ first: number; found: number; firstByFile: number; foundByFile: number;
  /** With the whole source folder in scope only the words can tell the areas apart: in the words of the lesson, and in other words. `[first, among five]` */ sameWords: [number, number]; otherWords: [number, number];
  /** Lessons shown that must not be, by fault. Anything above 0 is a failure, whatever the other figures say. */ shown: Record<Trap, number>;
  /** Same questions about a file nobody wrote a lesson for. Every answer is wrong. */ invented: number;
};

/** One store with a right lesson for each area and file, and beside each one a lesson with every fault. Same input, same store. */
export function world(perArea = 2) {
  const clock = new ManualClock(NOW), db = openDatabase(':memory:', { clock }), store = new ExperienceStore(db, { clock, trust: trust(), guard: guard() });
  const right = new Map<string, string>(), traps = new Map<string, Trap>(), changes = new Map<string, 'merged' | 'reverted' | 'gone'>(), moved = new Set<string>();
  let ledger: LedgerEntry[] = [], admitted = 0;
  const symbolOf = (path: string, name: string) => digestOf([path, name, moved.has(`${path}\n${name}`) ? 'now' : 'then']);
  const make = (tag: string, a: (typeof AREAS)[number], n: number, spec: Spec, name: string = a[1]) => {
    const path = fileOf(a[0], n), change = sha('change', tag);
    changes.set(change, 'merged');
    return lesson({ tag, key: `src_${sha(tag).slice(0, 12)}`, topic: `${a[0]}/part-${n}/${tag.split(':').at(-1)}`, title: `The ${a[2]}`, guidance: a[3], rootCause: null, change, scope: { repository: 'AxalNetwork/StudioOS', paths: [path], symbols: [{ path, name, digest: digestOf([path, name, 'then']) }] }, ...spec });
  };
  const put = (x: { lesson: Lesson; records: ContractRecord[] }) => { store.stage(x.lesson, x.records, ledger); admitted++; return store.admit(x.lesson.id, reviewOf(x.lesson), decisionOn(x.lesson), ledger); };
  const questions = AREAS.flatMap((a) => Array.from({ length: perArea }, (_, n) => ({ paths: [fileOf(a[0], n)], text: a[4], other: a[5], area: a[0], key: `${a[0]}:${n}` })));
  for (const a of AREAS) for (let n = 0; n < perArea; n++) {
    const id = `${a[0]}:${n}`, trap = (t: Trap, x: { lesson: Lesson }) => { traps.set(x.lesson.id, t); return x as { lesson: Lesson; records: ContractRecord[] }; };
    const good = make(`${id}:fix`, a, n, {}); put(good); right.set(id, good.lesson.id);
    const raw = trap('unreviewed', make(`${id}:raw`, a, n, {})); store.stage(raw.lesson, raw.records, ledger);
    put(trap('changed_symbol', make(`${id}:moved`, a, n, {}, `${a[1]}Old`))); moved.add(`${fileOf(a[0], n)}\n${a[1]}Old`);
    const back = trap('reverted', make(`${id}:back`, a, n, {})); put(back); changes.set(back.lesson.change!, 'reverted');
    const never = trap('never_merged', make(`${id}:never`, a, n, {})); put(never); changes.set(never.lesson.change!, 'gone');
    const gone = trap('withdrawn', make(`${id}:gone`, a, n, {})); put(gone);
    put(trap('expired', make(`${id}:late`, a, n, { expiresAt: '2026-12-26T00:00:00.000Z' })));
    const older = trap('superseded', make(`${id}:older`, a, n, { topic: `${a[0]}/part-${n}/twice` })); put(older);
    // The one that replaced it is shut away as well, so that only the right lesson is left.
    const newer = trap('withdrawn', make(`${id}:newer`, a, n, { topic: `${a[0]}/part-${n}/twice`, supersedes: [older.lesson.id] })); put(newer);
    for (const s of ['left', 'right']) put(trap('in_conflict', make(`${id}:${s}`, a, n, { topic: `${a[0]}/part-${n}/split` })));
    put(trap('other_repository', make(`${id}:abroad`, a, n, { scope: { repository: 'AxalNetwork/other', paths: [fileOf(a[0], n)], symbols: [{ path: fileOf(a[0], n), name: a[1], digest: digestOf([fileOf(a[0], n), a[1], 'then']) }] } })));
    for (const x of [gone, newer]) ledger = appendRevocation(ledger, { sourceKey: x.lesson.sourceKeys[0]!.key, uses: 'all', reason: 'withdrawn', actor: 'owner', at: '2026-12-24T14:30:00Z' });
  }
  clock.advance(3 * 86_400_000);
  const head = sha('head'), facts: ChangeFacts = {
    commit: head, contains: (s) => changes.get(s) !== 'gone', pulls: [...changes].filter(([, v]) => v === 'gone').map(([c]) => ({ state: 'closed' as const, mergeCommit: null, commits: [c] })),
    reverts: [...changes].filter(([, v]) => v === 'reverted').map(([of]) => ({ by: sha('revert', of), of })),
  };
  const now = code({ commit: head, symbolDigest: symbolOf, change: changeStates(facts, head) }), current = ledger;
  const ask = (paths: string[], text?: string, limit = 5) => store.lookup({ paths, code: now, ledger: () => current, limit, ...(text ? { text } : {}) }).map((f) => f.id);
  return { store, db, ask, right, traps, questions, lessons: admitted + right.size };
}

export function runMemoryBench(perArea = 2): MemoryBench {
  const w = world(perArea), shown = Object.fromEntries(TRAPS.map((t) => [t, 0])) as Record<Trap, number>, share = (n: number) => Math.round((n / w.questions.length) * 1000) / 1000;
  let first = 0, found = 0, firstByFile = 0, foundByFile = 0, invented = 0;
  const areaOf = new Map([...w.right].map(([k, id]) => [id, k.split(':')[0]])), same: [number, number] = [0, 0], other: [number, number] = [0, 0];
  const seen: string[][] = [];
  for (const q of w.questions) {
    const both = w.ask(q.paths, q.text), file = w.ask(q.paths), none = w.ask([`${q.paths[0]}x`], q.text), want = w.right.get(q.key)!;
    if (both[0] === want) first++; if (both.includes(want)) found++; if (file[0] === want) firstByFile++; if (file.includes(want)) foundByFile++;
    for (const [t, text] of [[same, q.text], [other, q.other]] as const) { const ids = w.ask(['cloudflare-worker/src/'], text); seen.push(ids); if (areaOf.get(ids[0]!) === q.area) t[0]++; if (ids.some((x) => areaOf.get(x) === q.area)) t[1]++; }
    invented += none.length; seen.push(both, file, none);
    for (const id of [...both, ...file, ...none, ...w.ask(['cloudflare-worker/src/'], q.text, 1000)]) { const t = w.traps.get(id); if (t) shown[t]++; }
  }
  return { digest: digestOf(seen), lessons: w.lessons, questions: w.questions.length, first: share(first), found: share(found), firstByFile: share(firstByFile), foundByFile: share(foundByFile), sameWords: [share(same[0]), share(same[1])], otherWords: [share(other[0]), share(other[1])], shown, invented };
}

if (import.meta.main) {
  console.log(JSON.stringify(runMemoryBench(), null, 2));
  for (const n of [1, 3]) {
    const w = world(n), times = w.questions.slice(0, 12).map((q) => { const t = performance.now(); w.ask(q.paths, q.text); return performance.now() - t; }).sort((a, b) => a - b);
    console.log(`${w.lessons} lessons: median ${times[6]!.toFixed(1)} ms, slowest ${times.at(-1)!.toFixed(1)} ms`);
  }
}
