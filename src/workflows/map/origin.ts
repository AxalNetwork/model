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
import type { CallFact, FunctionFacts, SqlFactOf } from './source.ts';
import { readPath, type Root, type UnreadKind } from './values.ts';
import { loaderFor, type BlobReader, type ThrownErrors } from './trace.ts';

export type Origin = Source & { /** One of several values that the code chooses between, so a check of it may have been a check of another. */ maybe?: true };
type Source =
  | { kind: 'asker' | 'literal' | 'made' | 'time' }
  | { kind: 'config'; name: string }
  /** Sent by the caller, as `param:project` or `body.id`. */
  | { kind: 'request'; name: string }
  /** A field of a row that the function at `row` found. */
  | { kind: 'row'; row: string; path: string[] }
  /** The result of a call that was not followed to its end. `lost` says where it ended. */
  | { kind: 'result'; call: string; path: string[]; lost: Lost }
  /** Worked out from values that were all followed, as `renewal:${invoice}`. It is none of them, so a check of one says nothing about it. */
  | { kind: 'derived'; of: Origin[] }
  | { kind: 'unknown'; why: string; lost: Lost };
/** Where a value was lost: the expression that was not followed, at its own place. */
export interface Lost { kind: UnreadKind; why: string; ref: SourceRef | null; syntax: string | null; /** Nothing is there: a field that the object lacks, or a function that gives no value. */ absent?: true }

export const originText = (origin: Origin): string => {
  switch (origin.kind) {
    case 'request': return `request ${origin.name}`;
    case 'row': return `row ${origin.row}${origin.path.length ? `.${origin.path.join('.')}` : ''}`;
    case 'result': return `result ${origin.call}${origin.path.length ? `.${origin.path.join('.')}` : ''}`;
    case 'config': return `setting ${origin.name}`;
    case 'derived': return `made from ${origin.of.map(originText).join(' and ')}`;
    case 'unknown': return `unknown: ${origin.why}`;
    default: return origin.kind;
  }
};

/** Of a function that is called at several places, the one call that is meant: the caller and the call in it. */
export type Pins = ReadonlyMap<string, { from: string; key: string }>;
const NO_PINS: Pins = new Map();
export interface Body { id: string; facts: FunctionFacts; calls: Map<string, GraphEdge>; targets: Map<string, GraphEdge[]>; place(at: { startLine: number; endLine: number; startByte: number; endByte: number }): SourceRef }
export interface Site { from: string; call: CallFact }
const DEPTH = 16;
/** Most values that one name is followed to. More would say nothing a reader can use. */
const WIDTH = 12;
/** Most steps for one value. Shared helpers with many callers can branch without end. */
const STEPS = 4_000;
const unknown = (kind: UnreadKind, why: string, ref: SourceRef | null = null, syntax: string | null = null): Origin => ({ kind: 'unknown', why, lost: { kind, why, ref, syntax } });
/** Nothing chooses no row, so it counts only where no other way gives a value. */
const nothing = (one: Origin): boolean => one.kind === 'unknown' && one.lost.absent === true;
const present = (list: Origin[]): Origin[] => { const some = list.filter((one) => !nothing(one)); return some.length ? some : list.slice(0, 1); };
const distinct = (list: Origin[]): Origin[] => { const all = [...new Map(present(list).sort((a, b) => Number(b.maybe ?? false) - Number(a.maybe ?? false)).map((one) => [originText(one), one])).values()]; return all.length > WIDTH ? [unknown('limit', `more than ${WIDTH} values`)] : all; };

const choice = (list: Origin[]): Origin[] => (list.length > 1 ? list.map((one) => ({ ...one, maybe: true as const })) : list);

export class Origins {
  readonly bodies: ReadonlyMap<string, Body>;
  private readonly sites: Map<string, Site[]>;
  private readonly entries: ReadonlySet<string>;
  private readonly known = new Map<string, Origin[]>();
  /** Rows of a function that is called at several places, by the name of one call. */
  readonly pinned = new Map<string, { row: string; pins: Pins }>();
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
  resolve(id: string, root: Root, pins: Pins = NO_PINS): Origin[] {
    const key = `${id} ${JSON.stringify(root)}${this.pinText(pins)}`;
    let found = this.known.get(key);
    if (!found) { this.steps = STEPS; found = this.follow(id, root, DEPTH, [], pins); if (this.steps < 0) found = [unknown('limit', 'a value with too many ways to follow')]; this.known.set(key, found); }
    return found;
  }
  private follow(id: string, root: Root, depth: number, seen: readonly string[], pins: Pins, parts = false): Origin[] {
    this.steps -= 1;
    if (this.steps < 0) return [];
    if (depth < 0) return [unknown('limit', 'the value is passed on too often to follow')];
    switch (root.from) {
      case 'asker': case 'literal': case 'made': case 'time': return [{ kind: root.from }];
      case 'config': return [{ kind: 'config', name: root.name }];
      case 'request': return [{ kind: 'request', name: root.name }];
      // The sign-in check leaves the account in the context.
      case 'context': {
        // What a middleware of this route put there with `c.set(name, value)`.
        const sets = [...this.bodies.values()].flatMap((body) => body.facts.calls.filter((call) => /^(?:c|ctx|context)\.set$/.test(call.text) && call.words[0] === root.name && call.args[1]).map((call) => ({ body, value: call.args[1]!.root })));
        const here = `${id}~${root.name}.${root.path.join('.')}`;
        const asker = /^(?:user|viewer|actor|caller|me|session|auth)$/i.test(root.name) && /^(?:id|uid|user_id|userId)$/.test(root.path.at(-1) ?? '');
        if (sets.length && !seen.includes(here)) {
          const found = choice(distinct(sets.flatMap(({ body, value }) => this.follow(body.id, readPath(value, root.path), depth - 1, [...seen, here], NO_PINS, parts))));
          // The name says who asks, unless what was put there under it is seen to be something that the request gave.
          if (!asker || found.some((one) => this.sent(one))) return found;
        }
        return [asker ? { kind: 'asker' } : unknown('framework', `the context value ${root.name}`)];
      }
      // A text or a hash is made from everything in the object. Nothing else takes an object as one value.
      case 'object': case 'layers': case 'list': {
        const inside = root.from === 'object' ? Object.values(root.fields) : root.from === 'layers' ? root.of : root.items.map((item) => item.root);
        if (!inside.length) return [{ kind: 'literal' }];
        return parts ? distinct(inside.flatMap((one) => this.follow(id, one, depth - 1, seen, pins, true))) : [unknown('object', root.from === 'list' ? 'a whole list' : 'a whole object')];
      }
      case 'derived': return [this.made(distinct(root.of.flatMap((one) => this.follow(id, one, depth - 1, seen, pins, true))))];
      case 'outer': {
        const path = id.slice(0, id.indexOf('#') + 1);
        const body = [...this.bodies.values()].find((one) => one.id.startsWith(path) && one.facts.starts.includes(root.at));
        return body ? this.follow(body.id, root.of, depth - 1, seen, pins, parts) : [unknown('source', 'a value of the function around this one, which was not read')];
      }
      case 'either': return choice(distinct(root.of.flatMap((one) => this.follow(id, one, depth - 1, seen, pins, parts))));
      case 'sql': return [{ kind: 'row', row: this.rowName(id, root.at, pins), path: root.path }];
      case 'param': {
        const wrapped = root.index > 0 ? this.wrapper(id) : [];
        const sites = [...wrapped, ...(this.sites.get(id) ?? [])];
        if (this.entries.has(id) && !wrapped.length) return [unknown('framework', 'a value that the framework passes')];
        if (!sites.length) return [unknown('caller', 'a parameter whose caller was not followed')];
        const here = `${id}#${root.index}.${root.path.join('.')}`;
        // A function that calls itself gives the value it was given.
        if (seen.includes(here)) return [];
        const pin = pins.get(id);
        const up = new Map([...pins].filter(([one]) => one !== id));
        const meant = pin ? sites.filter((site) => site.from === pin.from && site.call.key === pin.key) : sites;
        if (!meant.length) return [unknown('caller', 'the pinned call site was not read')];
        return distinct(meant.flatMap((site) => {
          const value = site.call.args[root.index]?.root;
          if (value) return this.follow(site.from, readPath(value, root.path), depth - 1, [...seen, here], up, parts);
          // An argument that is left out is nothing, when this is a plain call of the function by its name.
          const out = unknown('caller', 'an argument that this caller leaves out', this.bodies.get(site.from)?.place(site.call.place) ?? null, site.call.text);
          return [out.kind === 'unknown' && /[^.]*$/.exec(site.call.text)![0] === /[^#.]*$/.exec(id)![0] ? { ...out, lost: { ...out.lost, absent: true } } : out];
        }));
      }
      case 'call': {
        const body = this.bodies.get(id);
        const edges = (body?.targets.get(root.key) ?? []).filter((edge) => edge.resolution === 'resolved' && edge.to?.includes('#'));
        const place = body?.facts.calls.find((call) => call.key === root.key);
        const itself = (why: string, inner?: Lost): Origin => ({ kind: 'result', call: `${id}@${root.key}`, path: root.path, lost: inner ?? { kind: 'call', why, ref: place && body ? body.place(place.place) : null, syntax: place?.text ?? null } });
        if (edges.length !== 1) return [itself(edges.length ? 'the call can go to several functions' : 'the called function is not in the repository, or its name was not resolved')];
        const target = this.bodies.get(edges[0]!.to!);
        if (!target) return [itself('the called function was not read')];
        const here = `${id}@${root.key}`;
        const inner = new Map([...pins, [target.id, { from: id, key: root.key }]]);
        // What refuses with 401 when nobody is signed in gives the account of who asks, unless it is seen to be one that the request names.
        if (/^(?:id|uid|user_id)$/.test(root.path.at(-1) ?? '') && root.path.length <= 2 && target.facts.refusals.some((refusal) => refusal.status === 401)) {
          const given = seen.includes(here) ? [] : target.facts.returns.flatMap((one) => this.follow(target.id, readPath(one, root.path), depth - 1, [...seen, here], inner, parts));
          const origins = distinct(given);
          // A 401 is a refusal on one path. It cannot identify an opaque returned value on another.
          if (!origins.length) return [itself('the successful return of the sign-in check was not followed')];
          if (origins.some((one) => this.sent(one) || (one.kind !== 'asker' && one.kind !== 'row'))) return choice(origins);
          return [{ kind: 'asker' }];
        }
        // It gives a fixed value, or it only answers or refuses. A field of `null` is nothing too.
        if (!target.facts.returns.length) return target.facts.fixed && !root.path.length ? [{ kind: 'literal' }] : [{ kind: 'unknown', why: 'the called function gives no value', lost: { kind: 'call', why: 'the called function gives no value', ref: place && body ? body.place(place.place) : null, syntax: place?.text ?? null, absent: true } }];
        if (seen.includes(here)) return [itself('a function that calls itself')];
        const found = choice(distinct(target.facts.returns.flatMap((one) => this.follow(target.id, readPath(one, root.path), depth - 1, [...seen, here], inner, parts))));
        const lost = found.find((one) => one.kind === 'unknown');
        if (lost && nothing(lost)) return [lost];
        return lost?.kind === 'unknown' ? [itself(lost.why, lost.lost)] : found;
      }
      case 'unknown': { const lost = unknown(root.kind, root.why, root.at ? this.bodies.get(id)?.place(root.at) ?? null : null, root.syntax ?? null); return [root.absent && lost.kind === 'unknown' ? { ...lost, lost: { ...lost.lost, absent: true } } : lost]; }
      default: return root satisfies never;
    }
  }
  /** The request itself names this value, or the row it is read from. A session in a header or a cookie is how somebody signs in. */
  private sent(origin: Origin, depth = 2): boolean {
    if (origin.kind === 'request') return true;
    if (origin.kind !== 'row' || depth === 0) return false;
    const found = this.statement(origin.row);
    return found !== null && (found.sql.slots ?? []).some((slot) => slot.use === 'where' && slot.column !== null && this.follow(found.body.id, slot.root, DEPTH, [], this.pinned.get(origin.row)?.pins ?? NO_PINS).some((one) => (one.kind === 'request' ? !/^(?:header|cookie)/.test(one.name) && !/token|session|secret|code|hash/.test(slot.column!) : one.kind === 'row' && one.row !== origin.row && this.sent(one, depth - 1))));
  }
  private pinText(pins: Pins): string { return [...pins].filter(([id, site]) => this.places(id) !== 1 || !this.sites.get(id)?.some((one) => one.from === site.from && one.call.key === site.key)).map(([id, one]) => `~${id}<${one.from}@${one.key}`).sort().join(''); }
  /** At how many places a function is called. */
  private places(id: string): number { return this.sites.get(id)?.length ?? 0; }
  callsOf(id: string): readonly Site[] { return this.sites.get(id) ?? []; }
  /** A row by its statement, and by the call that found it when the function is called at several places. */
  rowName(id: string, at: number, pins: Pins = NO_PINS): string {
    const row = `${id}@${at}`;
    const name = `${row}${this.pinText(pins)}`;
    if (name !== row) this.pinned.set(name, { row, pins });
    return name;
  }
  /** `write(async (c, user, project) => …)`: the calls by which the wrapper runs what the route gave it. */
  private wrapper(id: string): Site[] {
    const body = this.bodies.get(id);
    const by = body?.facts.handedTo;
    const edges = by ? body.targets.get(by.key) ?? [] : [];
    const target = edges.length === 1 && edges[0]!.resolution === 'resolved' && edges[0]!.to ? this.bodies.get(edges[0]!.to) : undefined;
    const name = by && target?.facts.params[by.slot];
    return target && name ? target.facts.calls.filter((call) => call.param === name).map((call) => ({ from: target.id, call })) : [];
  }
  /** What a value is that is worked out from others. A new key makes the whole new; the clock and fixed texts name nothing. */
  private made(parts: Origin[]): Origin {
    const lost = parts.find((one) => (one.kind === 'unknown' && !nothing(one)) || one.kind === 'result');
    if (lost) return lost;
    if (parts.some((one) => one.kind === 'made')) return { kind: 'made' };
    const told = parts.filter((one) => one.kind !== 'literal' && one.kind !== 'config' && one.kind !== 'time' && one.kind !== 'unknown');
    return told.length ? { kind: 'derived', of: told.flatMap((one) => (one.kind === 'derived' ? one.of : [one])) } : { kind: parts.some((one) => one.kind === 'time') ? 'time' : 'literal' };
  }
  /** The statement that found a row, by the name `resolve` gives it. */
  statement(given: string): { body: Body; sql: SqlFactOf } | null {
    const row = this.pinned.get(given)?.row ?? given;
    const cut = row.lastIndexOf('@');
    const body = this.bodies.get(row.slice(0, cut));
    const sql = body?.facts.sql.find((one) => one.at === Number(row.slice(cut + 1)));
    return body && sql ? { body, sql } : null;
  }
}
