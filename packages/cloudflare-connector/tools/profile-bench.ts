/**
 * How often `selectTools` puts the right tool on the first page. It works in two steps, so an answer cannot help to choose:
 * `choose` gets the words of the questions and nothing else, and fixes every list with a digest. `score` then joins the labels.
 * No model is called. A tool that is visible is not yet a tool that a model picks, and that is not measured here.
 *
 *   node packages/cloudflare-connector/tools/profile-bench.ts
 */
import { readFileSync } from 'node:fs';
import { digestOf } from '../contracts.ts';
import type { Connector } from '../architecture/types.ts';
import { selectTools, type ToolProfile } from '../mcp/profile.ts';
import { toolName, type ToolChoice } from '../mcp/tools.ts';
import { ConnectorWorld, registry } from '../testing/world.ts';
import { pagesOf } from './small-model-bench.ts';

export const BUDGETS = [8000, 16_000] as const;
type Form = readonly [name: string, outputSchemas: boolean | 'compact'];
const FORMS: readonly Form[] = [['none', false], ['short', 'compact'], ['full', true]];
type Shown = { basis: ToolProfile['basis']; /** Tools on each page, as a real session sent them. */ pages: string[][]; bytes: number[] };
export type Chosen = { form: string; maxBytes: number; whole: Shown; lists: Shown[] };
export type Selection = { digest: string; chosen: Chosen[] };

const standing = (): { connector: Connector; clock: ConnectorWorld['clock'] } => { const w = new ConnectorWorld(); return { connector: w.connect().connector, clock: w.clock }; };
/** Only words go in. There is no parameter for a case, a family or a tool. */
export async function choose(texts: readonly string[], { connector, clock } = standing(), forms = FORMS): Promise<Selection> {
  const chosen: Chosen[] = [];
  for (const [form, outputSchemas] of forms) for (const maxBytes of BUDGETS) {
    const show = async (basis: ToolProfile['basis'], choice: ToolChoice): Promise<Shown> => { const { pages } = await pagesOf(connector, { ...choice, discovery: { clock, maxBytes } }); return { basis, pages: pages.map((p) => p.names), bytes: pages.map((p) => p.bytes) }; };
    const whole = await show('fallback', { outputSchemas }), lists: Shown[] = [];
    for (const text of texts) { const p = await selectTools(connector, { text }, { maxBytes, outputSchemas }); lists.push(p.basis === 'fallback' ? whole : { basis: p.basis, pages: [p.tools], bytes: [p.bytes] }); }
    chosen.push({ form, maxBytes, whole, lists });
  }
  return { digest: digestOf(chosen), chosen };
}

/** The tools that answer one question. Any of them is right. */
export type Want = { id: string; family: string; any: readonly string[] };
export type Score = { form: string; maxBytes: number; questions: number; /** On the first page of the whole list, and of the chosen one. */ before: number; first: number; /** On any page of the chosen list. A client that follows pages sees the whole list always. */ any: number; fallback: number; worst: string; bytesMean: number; bytesMost: number; tools: number; lost: string[]; /** Seen on the first page before, and not any more. */ worse: string[] };
export function score({ chosen }: Selection, wants: readonly Want[]): Score[] {
  const sees = (names: readonly string[] | undefined, w: Want): boolean => w.any.some((t) => names?.includes(t));
  return chosen.map(({ form, maxBytes, whole, lists }) => {
    if (lists.length !== wants.length) throw new Error('every question needs one list');
    const rows = wants.map((w, i) => { const l = lists[i]!; return { w, l, before: sees(whole.pages[0], w), first: sees(l.pages[0], w), any: sees(l.pages.flat(), w) }; });
    const families = [...new Set(wants.map((w) => w.family))].map((f) => { const of = rows.filter((r) => r.w.family === f); return { f, seen: of.filter((r) => r.first).length, n: of.length }; });
    const worst = families.reduce((a, b) => (b.seen / b.n < a.seen / a.n ? b : a)), mean = (v: number[]): number => v.reduce((a, b) => a + b, 0) / v.length;
    return {
      form, maxBytes, questions: rows.length, before: rows.filter((r) => r.before).length, first: rows.filter((r) => r.first).length, any: rows.filter((r) => r.any).length, fallback: rows.filter((r) => r.l.basis === 'fallback').length,
      worst: `${worst.f}, ${worst.seen} of ${worst.n}`, bytesMean: mean(rows.map((r) => r.l.bytes[0] ?? 0)), bytesMost: Math.max(...rows.flatMap((r) => r.l.bytes)), tools: mean(rows.map((r) => r.l.pages[0]?.length ?? 0)),
      lost: rows.filter((r) => !r.first).map((r) => r.w.id), worse: rows.filter((r) => r.before && !r.first).map((r) => r.w.id),
    };
  });
}

type Label = { caseId: string; kind: string; family: string; want: { tool: string }[] };
const json = (path: string): unknown => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const EXACT = new Set(registry.operations.filter((o) => o.approval === 'exact').map((o) => toolName(o.id)));
/** The public questions, in the order of the prompts. The six about D1 schemas have no tool in a standing grant. */
export function publicQuestions(): { texts: string[]; wants: () => { standing: (Want | null)[]; unavailable: number } } {
  const prompts = json('../../../eval/connector/cases/prompts.json') as { caseId: string; prompt: string }[];
  return {
    texts: prompts.map((p) => p.prompt),
    // Read only when somebody scores.
    wants: () => {
      const labels = new Map((json('../../../eval/connector/cases/labels.json') as Label[]).map((l) => [l.caseId, l]));
      const tool = prompts.map(({ caseId }) => { const l = labels.get(caseId); return l?.kind === 'tool' && l.want.length === 1 ? { id: caseId, family: l.family, any: [String(l.want[0]?.tool)] } : null; });
      return { standing: tool.map((w) => (w && !EXACT.has(w.any[0] ?? '') ? w : null)), unavailable: tool.filter((w) => w && EXACT.has(w.any[0] ?? '')).length };
    },
  };
}
export const unseenRequests = (): { text: string; any: string[] }[] => (json('../testing/unseen-requests.json') as { requests: { text: string; any: string[] }[] }).requests.map((r) => ({ text: r.text, any: r.any.map(toolName) }));
/** Leaves out the questions without a label. The lists were fixed before. */
export const only = (s: Selection, wants: readonly (Want | null)[]): [Selection, Want[]] => [{ ...s, chosen: s.chosen.map((c) => ({ ...c, lists: c.lists.filter((_, i) => wants[i]) })) }, wants.filter((w) => w !== null)];

const n = (v: number, digits = 0): string => v.toLocaleString('en-US', { maximumFractionDigits: digits });
export const profileTable = (rows: readonly Score[]): string => [
  '| Limit, output schemas | Right tool on the first page: whole list | Chosen list | Worst group | On any page | Whole list kept | Tools on the first page, mean | First page, bytes, mean | Largest answer, bytes |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ...rows.map((r) => `| ${n(r.maxBytes)}, ${r.form} | ${r.before} of ${r.questions} | ${r.first} of ${r.questions} | ${r.worst} | ${r.any} | ${r.fallback} | ${n(r.tools, 1)} | ${n(r.bytesMean)} | ${n(r.bytesMost)} |`),
].join('\n');
/** Both sets, chosen first and scored after. */
export async function measureProfiles(): Promise<{ digest: string; standing: Score[]; unavailable: number; unseen: Score[]; unanswerable: number }> {
  const world = standing(), known = publicQuestions(), requests = unseenRequests();
  const first = await choose(known.texts, world), second = await choose(requests.map((r) => r.text), world);
  const { standing: wants, unavailable } = known.wants();
  const mine = requests.map((r) => (r.any.length ? { id: r.text, family: 'all', any: r.any } : null));
  return { digest: digestOf([first.digest, second.digest]), standing: score(...only(first, wants)), unavailable, unseen: score(...only(second, mine)), unanswerable: mine.filter((w) => !w).length };
}

if (import.meta.main) {
  const start = performance.now(), m = await measureProfiles();
  console.log(`Lists fixed before the labels were read: ${m.digest}\n\n${profileTable(m.standing)}\n\n${m.unavailable} more questions need an approval for one exact read, so no list has their tool.\n\nRequests in free words:\n\n${profileTable(m.unseen)}\n\n${m.unanswerable} more have no read that answers them.\n`);
  for (const r of [...m.standing, ...m.unseen]) console.log(`${r.form}, ${r.maxBytes}: not on the first page: ${r.lost.join('; ') || 'none'}. Was there before: ${r.worse.join('; ') || 'none'}`);
  console.log(`\nWhich tool a model picks was not measured. ${((performance.now() - start) / 1000).toFixed(0)} s on Node ${process.versions.node}`);
}
