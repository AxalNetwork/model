/**
 * Follows a value of a statement back to where the request, the account or a row first gave it.
 *
 * `source.ts` says where a value comes from inside one function. This joins the functions of one trace: a parameter
 * is what each caller passes, and the result of a call is what the called function returns. Two values with the same
 * text here are one value. A value that cannot be followed is `unknown`, with the reason.
 */
import type { GraphEdge, GraphQueries } from '../../graph/index.ts';
import type { SourceRef } from '../../mirror/index.ts';
import type { WorkflowTrace } from './contract.ts';
import { readPath, type CallFact, type FunctionFacts, type Root, type SqlFactOf } from './source.ts';
import { loaderFor, type BlobReader, type ThrownErrors } from './trace.ts';

export type Origin = Source & { /** One of several values that the code chooses between, so a check of it may have been a check of another. */ maybe?: true };
type Source =
  | { kind: 'asker' | 'literal' | 'made' | 'time' }
  | { kind: 'config'; name: string }
  /** Sent by the caller, as `param:project` or `body.id`. */
  | { kind: 'request'; name: string }
  /** A field of a row that the function at `row` found. */
  | { kind: 'row'; row: string; path: string[] }
  | { kind: 'result'; call: string; path: string[] }
  | { kind: 'unknown'; why: string };

export const originText = (origin: Origin): string => {
  switch (origin.kind) {
    case 'request': return `request ${origin.name}`;
    case 'row': return `row ${origin.row}${origin.path.length ? `.${origin.path.join('.')}` : ''}`;
    case 'result': return `result ${origin.call}${origin.path.length ? `.${origin.path.join('.')}` : ''}`;
    case 'config': return `setting ${origin.name}`;
    case 'unknown': return `unknown: ${origin.why}`;
    default: return origin.kind;
  }
};

export interface Body { id: string; facts: FunctionFacts; calls: Map<string, GraphEdge>; targets: Map<string, GraphEdge[]>; place(at: { startLine: number; endLine: number; startByte: number; endByte: number }): SourceRef }
interface Site { from: string; call: CallFact }
const DEPTH = 8;
/** Most values that one name is followed to. More would say nothing a reader can use. */
const WIDTH = 12;
/** Most steps for one value. Shared helpers with many callers can branch without end. */
const STEPS = 4_000;
const unknown = (why: string): Origin => ({ kind: 'unknown', why });
const distinct = (list: Origin[]): Origin[] => { const all = [...new Map([...list].sort((a, b) => Number(b.maybe ?? false) - Number(a.maybe ?? false)).map((one) => [originText(one), one])).values()]; return all.length > WIDTH ? [unknown(`more than ${WIDTH} values`)] : all; };

const choice = (list: Origin[]): Origin[] => (list.length > 1 ? list.map((one) => ({ ...one, maybe: true as const })) : list);

export class Origins {
  readonly bodies: ReadonlyMap<string, Body>;
  private readonly sites: Map<string, Site[]>;
  private readonly entries: ReadonlySet<string>;
  private readonly known = new Map<string, Origin[]>();
  private steps = 0;
  private constructor(bodies: Map<string, Body>, sites: Map<string, Site[]>, entries: Set<string>) { this.bodies = bodies; this.sites = sites; this.entries = entries; }

  /** Reads the functions that the trace was read from, and no others. */
  static async of(trace: WorkflowTrace, options: { graph: GraphQueries; source: BlobReader; errors?: ThrownErrors }): Promise<Origins> {
    const loader = loaderFor(options.graph, options.source, options.errors);
    const bodies = new Map<string, Body>();
    for (const id of new Set([trace.route.id, ...trace.inputs.filter((item) => item.kind === 'function').map((item) => item.id)])) {
      const body = await loader.load(id);
      if (body?.facts) bodies.set(id, { id, facts: body.facts, calls: body.calls, targets: body.targets, place: (at) => ({ ...body.node.ref, startLine: at.startLine, endLine: at.endLine, startByte: at.startByte, endByte: at.endByte }) });
    }
    const sites = new Map<string, Site[]>();
    for (const [from, body] of bodies) for (const call of body.facts.calls) for (const edge of body.targets.get(call.key) ?? []) {
      if (edge.resolution === 'resolved' && edge.to && bodies.has(edge.to)) sites.set(edge.to, [...(sites.get(edge.to) ?? []), { from, call }]);
    }
    return new Origins(bodies, sites, new Set([trace.route.id, ...trace.edges.filter((edge) => edge.kind === 'passes' && edge.to).map((edge) => edge.to!)]));
  }

  /** Every value that `root` can have when this route runs. */
  resolve(id: string, root: Root): Origin[] {
    const key = `${id} ${JSON.stringify(root)}`;
    let found = this.known.get(key);
    if (!found) { this.steps = STEPS; found = this.follow(id, root, DEPTH, []); if (this.steps < 0) found = [unknown('a value with too many ways to follow')]; this.known.set(key, found); }
    return found;
  }
  private follow(id: string, root: Root, depth: number, seen: readonly string[]): Origin[] {
    this.steps -= 1;
    if (this.steps < 0) return [];
    if (depth < 0) return [unknown('the value is passed on too often to follow')];
    switch (root.from) {
      case 'asker': case 'literal': case 'made': case 'time': return [{ kind: root.from }];
      case 'config': return [{ kind: 'config', name: root.name }];
      case 'request': return [{ kind: 'request', name: root.name }];
      // The sign-in check leaves the account in the context.
      case 'context': return [/^(?:user|viewer|actor|caller|me|session|auth)$/i.test(root.name) && /^(?:id|uid|user_id|userId)$/.test(root.path.at(-1) ?? '') ? { kind: 'asker' } : unknown(`the context value ${root.name}`)];
      case 'object': return [unknown('a whole object')];
      case 'either': return choice(distinct(root.of.flatMap((one) => this.follow(id, one, depth - 1, seen))));
      case 'sql': return [{ kind: 'row', row: `${id}@${root.at}`, path: root.path }];
      case 'param': {
        if (this.entries.has(id)) return [unknown('a value that the framework passes')];
        const sites = this.sites.get(id) ?? [];
        if (!sites.length) return [unknown('a parameter whose caller was not followed')];
        const here = `${id}#${root.index}.${root.path.join('.')}`;
        // A function that calls itself gives the value it was given.
        if (seen.includes(here)) return [];
        return distinct(sites.flatMap((site) => {
          const value = site.call.args[root.index]?.root;
          return value ? this.follow(site.from, readPath(value, root.path), depth - 1, [...seen, here]) : [unknown('an argument that this caller leaves out')];
        }));
      }
      case 'call': {
        const body = this.bodies.get(id);
        const edges = (body?.targets.get(root.key) ?? []).filter((edge) => edge.resolution === 'resolved' && edge.to?.includes('#'));
        const itself: Origin = { kind: 'result', call: `${id}@${root.key}`, path: root.path };
        if (edges.length !== 1) return [itself];
        const target = this.bodies.get(edges[0]!.to!);
        if (!target) return [itself];
        // What refuses with 401 when nobody is signed in gives the account of who asks.
        if (/^(?:id|uid|user_id)$/.test(root.path.at(-1) ?? '') && root.path.length <= 2 && target.facts.refusals.some((refusal) => refusal.status === 401)) return [{ kind: 'asker' }];
        const here = `${id}@${root.key}`;
        if (!target.facts.returns.length || seen.includes(here)) return [itself];
        const found = choice(distinct(target.facts.returns.flatMap((one) => this.follow(target.id, readPath(one, root.path), depth - 1, [...seen, here]))));
        return found.every((one) => one.kind !== 'unknown') ? found : [itself];
      }
      case 'unknown': return [unknown(root.why)];
      default: return root satisfies never;
    }
  }
  /** The statement that found a row, by the name `resolve` gives it. */
  statement(row: string): { body: Body; sql: SqlFactOf } | null {
    const cut = row.lastIndexOf('@');
    const body = this.bodies.get(row.slice(0, cut));
    const sql = body?.facts.sql.find((one) => one.at === Number(row.slice(cut + 1)));
    return body && sql ? { body, sql } : null;
  }
}
