import type { Hit } from './store.ts';
import { related, type Related } from './expand.ts';
import { identifiers, terms, tokens } from './text.ts';

/** What a file is, read from its path alone. */
export const ROLES = ['decision', 'guide', 'schema', 'config', 'code'] as const;
export type Role = (typeof ROLES)[number];
export const roleOf = (path: string): Role => (/(?:^|\/)decisions?\/|(?:^|\/)(?:DECISIONS|CHANGELOG)\.md$/i.test(path) ? 'decision' : /\.mdx?$/.test(path) ? 'guide' : /\.sql$/.test(path) ? 'schema' : /\.(?:toml|ya?ml|jsonc?)$/.test(path) ? 'config' : 'code');

/** The form an answer must have. The question states it more often than it names the thing. */
export type Wants = 'duration' | 'amount' | 'place' | 'table' | 'route' | 'code' | 'schedule' | 'reason' | null;
const WANTS: [Exclude<Wants, null>, RegExp][] = [
  ['table', /\b(?:which|what) (?:\w+ )?(?:table|column)\b|\bwhich migration\b/i], ['route', /\b(?:which|what) (?:\w+ ){0,2}(?:endpoint|route)\b|\b(?:GET|POST|PUT|PATCH|DELETE) \//],
  ['duration', /\btime window\b|\bhow long\b/i], ['schedule', /\b(?:cron|schedule[ds]?|what time|when does|which day|on which)\b/i], ['duration', /\bhow (?:long|old|late|quickly|soon|often|recent)\b|\bby when\b|\b(?:delay|timeout|lifetime|expiry|time window|ttl)\b/i],
  ['amount', /\bhow (?:many|much|big|large|far)\b|\b(?:largest|smallest|maximum|minimum|most|least|fewest|limits?|cap|ceiling|size|score|percentage|share)\b/i],
  ['code', /\b(?:error|refusal|status|response|code|message|answer|return|come back|say|tell)\b/i], ['reason', /^\s*why\b/i],
  ['place', /\b(?:where|which (?:\w+ ){0,3}(?:file|module|script|function|helper|hook|service|component|object|class|handler))\b|\bwhat (?:helper|function)\b/i],
];
export const wants = (q: string): Wants => WANTS.find(([, re]) => re.test(q))?.[0] ?? null;
export const FORMS: Record<Exclude<Wants, null>, RegExp> = {
  duration: /\d[\d_]*\s*(?:-\s*)?(?:ms|milliseconds?|s|sec(?:ond)?s?|min(?:ute)?s?|h|hours?|days?|weeks?|months?|years?)\b|\w*(?:_MS|_SECONDS|_SEC|_MINUTES|_MIN|_HOURS|_DAYS|_TTL|Ms|Seconds|Minutes|Hours|Days)\w*\b[^\n]{0,30}\d|\b(?:60|24|3600|86400) ?\*|\* ?(?:60|24|3600|86_?400|1000)\b/,
  amount: /\d/, schedule: /cron|\b\d{1,2}:\d{2}\b|\bUTC\b|[\d*]+ [\d*/]+ [\d*]+ [\d*]+ [\d*,-]+/i,
  table: /\b(?:CREATE TABLE|ALTER TABLE|INSERT INTO|UPDATE|FROM|table)\b/i, route: /['"`/]\/?(?:api\/)?[\w:-]+\/|\b(?:GET|POST|PUT|PATCH|DELETE)\b/,
  code: /['"`][a-z]+(?:_[a-z]+)+['"`]|\b[45]\d\d\b|error|message/i, reason: /\b(?:because|so that|since|otherwise|instead|would|cannot|reason|avoid)\b/i,
  place: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|const|def|interface|type)\b|^\s*(?:\/\*\*|\/\/|#|""")/m,
};

/** Documents write small numbers as words. */
const NUMBER = String.raw`(?:\d[\d,.]*|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|eighteen|twenty|thirty|forty|fifty|sixty|ninety|half an?|once|twice)`;
const WRITTEN = new RegExp(`(?<![\\w.])${NUMBER}(?![\\w])|\\d`, 'i'), WRITTEN_TIME = new RegExp(`(?<![\\w.])${NUMBER}[\\s-]+(?:\\p{L}+\\s)?(?:milliseconds?|seconds?|minutes?|hours?|days?|weeks?|months?|quarters?|years?)\\b`, 'iu');
const MOMENT = /\b(?:january|february|march|april|may|june|july|august|september|october|november|december|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|after|before|once|until|every|on the day)\b/i;
/** Whether a sentence of a document has the form that the question asks for. `null` when it asks for none. */
export function answersInForm(question: string, text: string): boolean | null {
  const w = wants(question);
  // The other forms are read from the shape of code, and prose has no such shape.
  if (w !== 'amount' && w !== 'duration' && w !== 'schedule' && w !== 'reason') return null;
  return FORMS[w].test(text) || ((w === 'amount' || /\bhow often\b/i.test(question)) && WRITTEN.test(text)) || ((w === 'duration' || w === 'schedule') && WRITTEN_TIME.test(text)) || (w === 'schedule' && MOMENT.test(text));
}
/** False only when the question asks how many or how long and the text holds no amount at all. */
export function givesAmount(question: string, text: string): boolean {
  const w = wants(question);
  return (w !== 'amount' && w !== 'duration') || FORMS.amount.test(text) || /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|twelve|once|twice|half|hourly|daily|weekly|monthly|never|no|unlimited)\b/i.test(text);
}

/** Words that name a part of the repository or a language, and the files they mean. */
const PLACES: [RegExp, RegExp][] = [
  [/\b(?:python|fastapi|pydantic)\b/i, /\.py$/], [/\b(?:worker|worker's|endpoint|api|route|durable object|cron|queue)\b/i, /worker\/src\//], [/\bmigrations?\b|\bschema\b|\bdatabase\b.{0,30}\b(?:stop|enforce|prevent|allow)\b/i, /\.sql$/],
  [/\b(?:workflow|github action|ci job)s?\b/i, /\.github\/workflows\//], [/\bnpm (?:run|script)\b/i, /package\.json$/], [/\b(?:page|screen|browser|tab|button|react|hook|component|frontend|front-end|ui|displayed|web app)\b/i, /frontend\/|\.[jt]sx$/],
  [/\b(?:script|importer)s?\b/i, /(?:^|\/)scripts\//], [/\b(?:runbook|guide|policy|decision|proposal|pilot|rule)\b|\b(?:do|should|can|may|must) (?:i|we)\b/i, /\.md$/], [/\b(?:binding|wrangler|cron|queue|dead.letter)\b/i, /wrangler\.\w+$/],
];

/** Everything a passage is judged by besides its raw word score. All of it is read from the question and the passage. */
export type Signals = { passage: number; file: number; covered: number; near: number; head: number; form: number; names: number; brief: number; decision: number; guide: number; hint: number; path: number; pairs: number };
const WINDOW = 45;

export function signals(question: string, hits: { hit: Hit; passageScore: number; fileScore: number }[], weights: Map<string, number>, others: Related = related): Signals[] {
  const q = [...new Set(terms(question))], total = q.reduce((s, t) => s + (weights.get(t) ?? 0), 0) || 1;
  const stands = new Map<string, [string, number][]>();
  const put = (w: string, t: string, share: number) => { const l = stands.get(w) ?? []; l.push([t, share]); stands.set(w, l); };
  for (const t of q) { put(t, t, 1); for (const r of others(t)) put(r, t, 0.5); }
  const cover = (words: Iterable<string>) => { const best = new Map<string, number>(); for (const w of words) for (const [t, s] of stands.get(w) ?? []) if (s > (best.get(t) ?? 0)) best.set(t, s); let sum = 0; for (const [t, s] of best) sum += s * (weights.get(t) ?? 0); return sum / total; };
  const meant = PLACES.filter(([w]) => w.test(question)).map(([, f]) => f), ordered = terms(question), couples = ordered.slice(1).map((t, i) => [ordered[i]!, t] as const).filter(([a, b]) => a !== b);
  const want = wants(question), names = identifiers(question);
  const top = (f: (h: (typeof hits)[number]) => number) => Math.max(1e-9, ...hits.map(f));
  const maxPassage = top((h) => h.passageScore), maxFile = top((h) => h.fileScore);
  return hits.map(({ hit, passageScore, fileScore }) => {
    const words = tokens(hit.text), heading = tokens([hit.title, ...hit.heading].join(' ')), role = roleOf(hit.sourceId);
    let near = 0;
    for (let i = 0; i < words.length; i += 15) { near = Math.max(near, cover(words.slice(i, i + WINDOW))); if (i + WINDOW >= words.length) break; }
    const spots = new Map<string, number[]>();
    if (couples.length) words.forEach((w, i) => { for (const [t, s] of stands.get(w) ?? []) if (s === 1) spots.set(t, [...(spots.get(t) ?? []), i]); });
    const together = couples.filter(([a, b]) => spots.get(a)?.some((i) => spots.get(b)?.some((j) => j > i && j - i <= 3))).length;
    const all = `${hit.text} ${hit.sourceId} ${hit.heading.join(' ')}`.toLowerCase();
    return {
      passage: passageScore / maxPassage, file: fileScore / maxFile, covered: cover([...words, ...heading]), near, head: cover(heading), form: want && FORMS[want].test(hit.text) ? 1 : 0,
      names: names.length ? names.filter((n) => all.includes(n)).length / names.length : 0, brief: words.length < 12 ? 1 : 0,
      decision: Number(role === 'decision'), guide: Number(role === 'guide'),
      hint: meant.some((f) => f.test(hit.sourceId)) ? 1 : 0, path: cover(tokens(hit.sourceId)), pairs: couples.length ? together / couples.length : 0,
    };
  });
}

/**
 * Weights set on development questions about StudioOS, with a penalty that keeps them near their starting values.
 * They are few enough to read. Nothing here was set on a qualification question.
 */
export const WEIGHTS: Signals = { passage: 5.8, file: 3.7, covered: 2.9, near: 3.4, head: 1.3, form: 2.4, names: 0.5, brief: 0.5, decision: -0.4, guide: 1.1, hint: 1.4, path: 0.8, pairs: 1.3 };
export const weigh = (s: Signals): number => (Object.keys(WEIGHTS) as (keyof Signals)[]).reduce((n, k) => n + WEIGHTS[k] * s[k], 0);

/**
 * How likely the leading passage is to answer, set on development questions. `spread` is how far it stands above the
 * tenth one: a passage that answers sticks out of the crowd, and its distance to the second says much less, because the
 * second is often the next part of the same file. See the measurements in docs/intake/RETRIEVAL.md before trusting it.
 */
export function certainty(s: Pick<Signals, 'covered' | 'head'>, spread: number, unseen: number): number {
  return 1 / (1 + Math.exp(-(-3.5 + 2.3 * s.covered + 1.5 * s.head + 1.9 * Math.min(2, Math.max(0, spread) / 5) - 4.7 * unseen)));
}
/**
 * The same for a document, where the figures above say nothing: on questions about documents they told right from wrong no
 * better than a coin. What helps is how much of the question one sentence speaks to, how far the best other document is
 * behind, and whether that sentence has the form of an answer. `form` is null when the question asks for no form.
 */
export function documentCertainty(x: { cover: number; lead: number; form: boolean | null }): number {
  return 1 / (1 + Math.exp(-(-2 + 1.3 * x.cover + 1.1 * Math.min(1, Math.max(0, x.lead) / 7.5) + 1.2 * (x.form === null ? 0.5 : Number(x.form)))));
}
/** Its own floor, because the two scales are not the same. */
export const MIN_DOCUMENT_CERTAINTY = 0.6;
/** Below this an answer is refused, and the best places to look are given instead. */
export const MIN_CERTAINTY = 0.45;
/** Which passage the leader is compared with. */
export const CROWD = 9;
/** The distance that is assumed when there are fewer passages than that. It is three quarters of the most that counts. */
export const NO_CROWD = 7.5;
