/**
 * Whether the row that a statement changes is the one that was checked (#27).
 *
 * `isolation.ts` says which columns a statement names. This follows their values. A route that checks membership of
 * `param:project` and then deletes by `param:answer` has checked one thing and changed another, whatever the columns
 * are called. The result is about source text at one commit. It never says that a request succeeds or that a service
 * can be attacked: a constraint, another layer or a key that nobody can guess is outside of what is read here.
 */
import type { Graph } from '../../graph/index.ts';
import type { SourceRef } from '../../mirror/index.ts';
import type { AuthorityBasis, Effect, WorkflowTrace } from './contract.ts';
import { ACTOR, firm, holderOf, tableColumns, TOKEN } from './isolation.ts';
import { Origins, originText, type Body, type Lost, type Origin, type Pins } from './origin.ts';
import type { Denied, RefusalFact, SqlFactOf } from './source.ts';
import type { BlobReader, ThrownErrors } from './trace.ts';

/**
 * `held`: a value that chooses the row is the person who asks, or was itself checked before. `no-value`: no
 * value of the request or of a row chooses it, as in upkeep of every expired row. `other-value`: a person, a
 * project or a sponsor is checked, and the row is chosen by other values only. `role-only`: the only check is of a role.
 * `no-check`: no such check was found. `unsettled`: a value or a part of the statement could not be followed.
 */
export type RowVerdict = 'held' | 'no-value' | 'other-value' | 'role-only' | 'no-check' | 'unsettled';
/** `asker`: who asks. `checked`: compared before the first write. `secret`: a token. `new`: made by this request. `request`: sent by the caller. `row`: from a row that nothing tied to the caller. `fixed`: written in the source. */
export type ValueStanding = 'asker' | 'checked' | 'secret' | 'new' | 'request' | 'row' | 'fixed' | 'unknown';
export interface RowValue { column: string; standing: ValueStanding; /** Where the value comes from, in words. */ from: string; /** Set when other ways give a value that was checked. */ some?: true; /** Where an `unknown` value was lost. */ lost?: Lost }
export interface RowTie {
  effect: string; op: Effect['op']; table: string | null; verdict: RowVerdict;
  /** Values that choose the row, or that say whom a new row belongs to. */
  values: RowValue[];
  /** The table has a column for a person, project, sponsor or party, or points to a table that has. */
  owned: boolean;
  /** `complete` when nothing that was left out could change the verdict. */
  evidence: 'complete' | 'incomplete';
  /** What was left out. */
  open: string[];
  /** Why the row is `unsettled`: each value or part of the statement that was not followed, and where. */
  lost: Lost[];
  ref: SourceRef;
  /** The checks that were compared with. */
  checks: SourceRef[];
}
export interface RowTies {
  route: string; commit: string; rows: RowTie[];
  /** Changes of an owned row whose value nothing ties to the caller, with complete evidence first. A list to read, not a list of faults. */
  review: string[];
}

const TENANT: AuthorityBasis[] = ['project', 'person', 'sponsor'];
const KEY = /^(?:id|uid|uuid|slug|code|key)$/;
const LINK = /^(.+)_(?:id|uid)$/;
/** `target_id` of one table and `target_id` of another need not be the same thing. */
const GENERIC = /^(?:target|source|parent|entity|item|external|object|subject|resource|ref|reference|related|record|owner)$/;
/** `deals` and `deal`, `companies` and `company`, `analyses` and `analysis`. */
const entity = (name: string): string => { const low = name.toLowerCase(); return /ys[ei]s$/.test(low) ? low.replace(/yses$/, 'ysis') : low.replace(/ies$/, 'y').replace(/([^s])s$/, '$1'); };
/** `venture_id`, `company_id` and `project_id` name one record in StudioOS. The tables with these names have keys of their own. */
const VENTURE = /^(?:venture|company|project)$/;
interface Entities { has(name: string): boolean; /** Tables by each end of their names: `competitor_analysis` under `analysis`. */ longer: Map<string, string[]> }
const ENTITIES = new WeakMap<object, Entities>();
const entitiesOf = (columns: ReturnType<typeof tableColumns>): Entities => {
  const known = ENTITIES.get(columns);
  if (known) return known;
  const all = new Set([...columns.keys()].map(entity));
  const longer = new Map<string, string[]>();
  for (const name of all) for (let at = name.indexOf('_'); at >= 0; at = name.indexOf('_', at + 1)) longer.set(name.slice(at + 1), [...(longer.get(name.slice(at + 1)) ?? []), name]);
  const made: Entities = { has: (name) => all.has(name), longer };
  ENTITIES.set(columns, made);
  return made;
};
/** What a column names when it chooses a row of `table`: `id` of `deals` and `deal_id` elsewhere are both a deal. */
const names = (table: string | null, column: string): string | null => (KEY.test(column) ? (table === null ? null : entity(table)) : LINK.exec(column)?.[1] ? (GENERIC.test(LINK.exec(column)![1]!) && table !== null ? `${entity(table)}.` : '') + entity(LINK.exec(column)![1]!) : null);
/** `!row`, `row == null`: nothing was found. */
const NOTHING = /^!\s*\w+$|^\w+\s*={2,3}\s*(?:null|undefined)$/;
/** Text of access limits that name something not read. The others are counts of guards that are already weighed. */
const HIDDEN = /^(?!\d+ )/;

export async function rowTies(trace: WorkflowTrace, options: { graph: Graph; source: BlobReader; errors?: ThrownErrors; /** Also sort what the handler reads. */ reads?: boolean; /** When the caller has them already. */ origins?: Origins }): Promise<RowTies> {
  const columns = tableColumns(options.graph);
  const origins = options.origins ?? await Origins.of(trace, options);
  const bodies = [...origins.bodies.values()];
  const guards = trace.guards.filter((guard) => firm(guard) && guard.beforeFirstWrite !== false);
  const tenant = guards.filter((guard) => guard.basis.some((item) => TENANT.includes(item.kind)));
  const role = guards.some((guard) => guard.basis.some((item) => item.kind === 'role'));

  const tables = entitiesOf(columns);
  /** `analysis_id` of `competitor_sources` is a `competitor_analysis`: the tables share the first word, and no table is an `analysis` alone. */
  const sibling = (from: string, name: string): string[] => {
    const [only, other] = tables.has(name) ? [] : tables.longer.get(name) ?? [];
    return only && !other && from.startsWith(only.slice(0, -name.length)) ? [only] : [];
  };
  const parentsOf = new Map<string, { column: string; parent: string }[]>();
  /** What a column names. `step_id` whose foreign key goes to `formation_steps` names a formation step, and no other step. */
  const called = (table: string | null, column: string): string[] => {
    const name = names(table, column);
    if (name === null) return [];
    if (table === null || KEY.test(column)) return [name];
    const from = table.toLowerCase();
    const parents = parentsOf.get(from) ?? options.graph.tableKeys(from).results.flatMap((edge) => (edge.kind === 'foreign-key' && edge.from === `table:${from}` && edge.to !== null ? [{ column: edge.label.toLowerCase().split(' -> ')[0]!.replace(/[()]/g, ''), parent: entity(edge.to.replace(/^table:/, '')) }] : []));
    parentsOf.set(from, parents);
    const own = parents.filter((one) => one.column === column).map((one) => one.parent);
    if (own.length) return [...new Set([...own, ...(own.includes(name) || VENTURE.test(name) ? [name, ...(VENTURE.test(name) ? ['project'] : [])] : [])])];
    return VENTURE.test(name) ? [...new Set([name, 'project'])] : [name, ...sibling(from, name)];
  };

  /** Values that a check compared, by what they name. Rows that a check or their own statement tied to the caller. */
  const checked = new Map<string, Set<string>>();
  const held = new Set<string>();
  /** Held rows that are known to exist, because a field of them was compared. */
  const seen = new Set<string>();
  /** Values and rows that were checked on some ways only. */
  const maybe = new Set<string>();
  /** Mixes that a check compared as they are. What they are made from was not compared. */
  const mixed = new Set<string>();
  let grew = true;
  /** One of a list. A check of one says nothing about the next one, and which one it was is not followed. */
  const oneOf = (origin: Origin): boolean => (origin.kind === 'row' || origin.kind === 'result' ? origin.path.includes('[]') : origin.kind === 'request' && origin.name.split('.').includes('[]'));
  const learn = (given: Origin, what: string[], sure = true): void => {
    if (!sure && given.kind === 'derived') return;
    if (given.kind === 'derived') { const text = originText(given); if (!mixed.has(text)) { mixed.add(text); grew = true; } return; }
    const origin = oneOf(given) || !sure ? { ...given, maybe: true as const } : given;
    if (!what.length || !['request', 'row', 'result'].includes(origin.kind)) return;
    const text = originText(origin);
    if (origin.maybe) { if (!maybe.has(text)) { maybe.add(text); grew = true; } if (origin.kind === 'row' && origin.path.length) doubt(origin.row); return; }
    const known = checked.get(text) ?? checked.set(text, new Set()).get(text)!;
    for (const one of what) if (!known.has(one)) { known.add(one); grew = true; }
    // The row's own project is one that the caller may use, so the row is too.
    if (origin.kind === 'row' && origin.path.length) hold(origin.row, true);
  };
  /** A row that every call of a function finds held is held for each call. */
  const isHeld = (row: string): boolean => held.has(row) || held.has(origins.pinned.get(row)?.row ?? row);
  const isSeen = (row: string): boolean => seen.has(row) || seen.has(origins.pinned.get(row)?.row ?? row);
  const hold = (row: string, exists = false): void => { if (!held.has(row) || (exists && !seen.has(row))) { held.add(row); if (exists) seen.add(row); grew = true; } };
  const doubt = (row: string): void => { if (!maybe.has(row)) { maybe.add(row); grew = true; } };
  const compared = (origin: Origin, sure = true): void => { if (origin.kind === 'row') { if (!sure || origin.maybe || oneOf(origin)) doubt(origin.row); else hold(origin.row, true); } };
  // --- Who gets no further -------------------------------------------------

  /** A place where a check looks at a row or a holder, with the call that leads there. `sure`: whoever is denied there does not reach the change. */
  interface Look { body: Body; pins: Pins; denied: Denied; sure: boolean }
  const writes = trace.effects.filter((effect) => effect.phase === 'handler' && ['insert', 'update', 'delete'].includes(effect.op));
  /** The calls of a function that every request makes and waits for, before its caller writes anything. A handler has none. */
  const callsOf = (body: Body): { pins: Pins; sure: boolean }[] => {
    const sites = origins.callsOf(body.id);
    if (!sites.length) return [{ pins: new Map(), sure: true }];
    return sites.map(({ from, call }) => ({ pins: new Map([[body.id, { from, key: call.key }]]), sure: !call.conditional && !(call.caught && call.resumes) && !call.floating && !(body.facts.async && origins.bodies.get(from)?.facts.unawaited.includes(call.key)) && !writes.some((effect) => effect.in === from && effect.ref.endByte <= call.place.startByte) }));
  };
  const guardsOf = Map.groupBy(trace.guards, (guard) => `${guard.in}@${guard.ref.startByte}`);
  const stands = (body: Body, refusal: RefusalFact): boolean => {
    if (refusal.caught && refusal.resumes) return false;
    const own = guardsOf.get(`${body.id}@${refusal.place.startByte}`) ?? [];
    return own.length ? own.some((guard) => !guard.conditional && !guard.avoidable && guard.beforeFirstWrite !== false && (guard.reaches === 'answered' || guard.stops === true)) : refusal.thrown || (refusal.status === null && refusal.via.length > 0 && !origins.callsOf(body.id).length);
  };
  /** Down into the function that said no: what it looked at, as far as its answer tells it. */
  const behindNo = (body: Body, denied: Denied, pins: Pins, sure: boolean, depth = 4): Look[] => {
    if (denied.on !== 'call') return [{ body, pins, denied, sure }];
    const edges = (body.targets.get(denied.key) ?? []).filter((edge) => edge.resolution === 'resolved' && edge.to?.includes('#'));
    const target = edges.length === 1 ? origins.bodies.get(edges[0]!.to!) : undefined;
    if (!target || depth === 0) return [];
    // A promise is never nothing, so a test of it refuses nobody.
    const waited = !target.facts.async || !body.facts.unawaited.includes(denied.key);
    return target.facts.says.filter((one) => one.as === denied.as).flatMap((one) => behindNo(target, one.denied, new Map([...pins, [target.id, { from: body.id, key: denied.key }]]), sure && waited, depth - 1));
  };
  /** A right that some requests miss, or that comes after a write. The row then says so in `open`, so nothing is learned from it. */
  const told = (body: Body, refusal: RefusalFact): boolean => { const own = guardsOf.get(`${body.id}@${refusal.place.startByte}`) ?? []; return own.length > 0 && own.every((guard) => guard.kind === 'authorization' && guard.basis.length > 0 && !(firm(guard) && guard.beforeFirstWrite !== false)); };
  const looks = bodies.flatMap((body) => body.facts.refusals.filter((refusal) => !told(body, refusal)).flatMap((refusal) => { const firmly = stands(body, refusal); return callsOf(body).flatMap(({ pins, sure }) => [...refusal.shown.sure.flatMap((denied) => behindNo(body, denied, pins, firmly && sure)), ...refusal.shown.open.flatMap((denied) => behindNo(body, denied, pins, false))]); }));
  /** What somebody was denied at one place, over every refusal. */
  const lookAt = (body: Body, on: 'row' | 'mark', at: number): Look[] => looks.filter((look) => look.body === body && look.denied.on === on && look.denied.at === at);

  /** The key of a held row finds the same row again. It counts only when a missing row ends the request. */
  const keysOf = (row: string): void => {
    const found = origins.statement(row);
    if (!found || found.sql.op !== 'select') return;
    const { body, sql } = found;
    const own = origins.pinned.get(row);
    const learnAll = (pins: Pins, sure: boolean): void => { for (const slot of choosing(sql)) if (slot.either === null && (slot.inner === null || !sure)) for (const origin of origins.resolve(body.id, slot.root, pins)) if (origin.kind !== 'row' || !origin.path.length || !isHeld(origin.row)) learn(origin, called(sql.table, slot.column!), sure); };
    if (!isHeld(row)) { learnAll(own?.pins ?? new Map(), false); return; }
    if (isSeen(row)) { learnAll(own?.pins ?? new Map(), true); return; }
    for (const look of lookAt(body, 'row', sql.at)) if (!own || origins.rowName(body.id, sql.at, look.pins) === row) learnAll(look.pins, look.sure);
  };
  const tablesOf = (row: string): string[] => { const found = origins.statement(row); return found ? found.body.facts.sql.filter((sql) => sql.at === found.sql.at && sql.table !== null).map((sql) => sql.table!.toLowerCase()) : []; };

  type Slot = NonNullable<SqlFactOf['slots']>[number];
  /** Set once every check is known. */
  let settledChecks = false;
  const behind = new Map<string, Lost | null>();
  /** What was not followed in the choice of a row. Such a row may be a checked one, so its fields are not known to be unchecked. */
  const unreadBehind = (row: string, { body, sql }: { body: Body; sql: SqlFactOf }): Lost | null => {
    const known = behind.get(row);
    if (known !== undefined) return known;
    behind.set(row, null);
    const slots = choosing(sql);
    const lost = slots.map((slot) => standing(body, sql.table?.toLowerCase() ?? null, slot, origins.pinned.get(row)?.pins)).find((value) => value.standing === 'unknown')?.lost ?? (sql.slots === null || sql.unplaced > 0 ? { kind: 'statement' as const, why: 'the values that choose the row are not written beside the statement', ref: body.place(sql.place), syntax: null } : null);
    behind.set(row, lost);
    return lost;
  };
  const TIES: ValueStanding[] = ['asker', 'checked', 'secret', 'new'];
  const standing = (body: Body, table: string | null, slot: Slot, pins?: Pins): RowValue => {
    const column = slot.column!;
    const what = called(slot.inner ?? table, column);
    const list = origins.resolve(body.id, slot.root, pins).map((origin): RowValue => {
      const as = (value: ValueStanding, from = originText(origin)): RowValue => ({ column, standing: value, from });
      const not = (from: string, lost: Lost['kind'] | Lost): RowValue => ({ column, standing: 'unknown', from, lost: typeof lost === 'string' ? { kind: lost, why: from, ref: null, syntax: null } : lost });
      if (origin.kind === 'asker') return holderOf(column) !== null || what.includes('user') || column === 'email' ? as('asker', 'who asks') : not('who asks', 'identity');
      if (origin.kind === 'made') return as('new', 'made by this request');
      if (origin.kind === 'literal' || origin.kind === 'config' || origin.kind === 'time') return as('fixed', origin.kind === 'time' ? 'the clock' : 'written in the source');
      if (origin.kind === 'unknown') return not(origin.why, origin.lost);
      if (origin.kind === 'request' && TOKEN.test(column)) return as('secret');
      if (origin.kind === 'derived') {
        // `sha256(token)`. Any other mix is as good as its weakest part, and a part that was checked does not make the whole checked.
        if (TOKEN.test(column) && origin.of.every((one) => one.kind === 'request')) return as('secret');
        const tied = origin.of.some((one) => one.kind === 'asker' || checked.has(originText(one)) || maybe.has(originText(one)) || (one.kind === 'row' && (isHeld(one.row) || maybe.has(one.row))));
        if (tied) return not('made from a value that was checked and from others', 'identity');
        if (mixed.has(originText(origin))) return not('a value that is worked out, and that a check compared', 'identity');
        return as(origin.of.some((one) => one.kind === 'row') ? 'row' : 'request');
      }
      const known = checked.get(originText(origin));
      if (known && what.some((one) => known.has(one))) return as('checked');
      // What an insert returns is the row it has just made, unless it can change one that was there.
      const made = origin.kind === 'row' && origin.path.length > 0 ? origins.statement(origin.row)?.sql : undefined;
      if (made?.op === 'insert') return made.upsert ? not('the row of an insert that can also change one that was there', 'identity') : as('new', 'the row that this request made');
      if ((!known && maybe.has(originText(origin))) || (origin.kind === 'row' && maybe.has(origin.row) && !isHeld(origin.row))) return not('compared on some ways only, in one of several tables, or without a refusal that was shown', 'branch');
      if (origin.kind === 'row') {
        const found = origins.statement(origin.row);
        const field = origin.path.at(-1) ?? '';
        const place = found ? found.body.place(found.sql.place) : null;
        const from = `${field || 'a value'} of the row read at ${place ? `${place.path}:${place.startLine}` : 'an unknown place'}`;
        if (isHeld(origin.row)) {
          const same = field === column || tablesOf(origin.row).some((one) => called(one, field).some((name) => what.includes(name)));
          return same ? as('checked', from) : not(`${from}, which names something else than ${column}`, 'identity');
        }
        const unread = settledChecks && found ? unreadBehind(origin.row, found) : null;
        return unread ? not(`${from}, which was itself chosen by a value that was not followed`, { ...unread }) : as('row', from);
      }
      if (known && what.some((one) => VENTURE.test(one)) && [...known].some((one) => VENTURE.test(one))) return not(`checked as the key of a ${[...known].join(' or ')}, and ${table ?? 'this table'} has keys of its own`, 'identity');
      // `licence_id` and the key of `territory_licences` may be the same thing. Only a foreign key says so.
      if (known && [...known].some((name) => what.some((one) => name.endsWith(`_${one}`) || one.endsWith(`_${name}`)))) return not(`checked as the key of a ${[...known].join(' or ')}, which may be something else than ${column}`, 'identity');
      const last = (name: string): string => name.slice(name.indexOf('.') + 1);
      if (known && what.some((one) => one.includes('.') && [...known].some((name) => last(name) === last(one)))) return not(`checked under the same name ${column} in another table, where it may be something else`, 'identity');
      if (origin.kind === 'result') return not('the result of a function that was not followed to its end', origin.lost);
      return as('request');
    });
    // The value can be any of them, so the weakest counts.
    const order: ValueStanding[] = ['unknown', 'row', 'request', 'fixed', 'new', 'secret', 'checked', 'asker'];
    const [weakest] = list.sort((a, b) => order.indexOf(a.standing) - order.indexOf(b.standing));
    if (weakest) return list.some((one) => TIES.includes(one.standing)) && !TIES.includes(weakest.standing) ? { ...weakest, some: true } : weakest;
    return { column, standing: 'unknown', from: 'no value was found', lost: { kind: 'limit', why: 'no value was found', ref: null, syntax: null } };
  };
  const choosing = (sql: SqlFactOf): Slot[] => (sql.slots ?? []).filter((slot) => slot.use === 'where' && slot.op !== 'other' && slot.column !== null && slot.joined);
  /** Whether the values hold the row: one that must match, or one on every side of an `OR`. */
  const holds = (slots: Slot[], values: RowValue[]): boolean => {
    if (slots.some((slot, i) => slot.either === null && TIES.includes(values[i]!.standing))) return true;
    const groups = new Map<number, { arms: number; tied: Set<number> }>();
    slots.forEach((slot, i) => { if (!slot.either) return; const group = groups.get(slot.either.group) ?? { arms: slot.either.arms, tied: new Set() }; group.arms = Math.max(group.arms, slot.either.arms); if (TIES.includes(values[i]!.standing)) group.tied.add(slot.either.arm); groups.set(slot.either.group, group); });
    return [...groups.values()].some((group) => group.tied.size >= group.arms);
  };

  // --- What the checks compared -------------------------------------------

  const evidence = tenant.flatMap((guard) => guard.basis.filter((item) => TENANT.includes(item.kind)).map((item) => ({ guard, item })));
  const at = (ref: SourceRef): Body[] => bodies.filter((body) => body.id.startsWith(`${ref.path}#`) && body.facts.place.startByte <= ref.startByte && ref.endByte <= body.facts.place.endByte);
  const selects = new Map(bodies.flatMap((body) => body.facts.sql.filter((sql) => sql.op === 'select').map((sql) => [`${body.id}@${sql.at}`, { body, sql }])));
  for (const look of looks) if (look.denied.on === 'row') origins.rowName(look.body.id, look.denied.at, look.pins);
  /** What a refusal hands to the check that decides it: `if (!canWrite(project, user)) return 403`. It counts for sure only where the check is seen to compare it. */
  const handed = tenant.flatMap((guard) => { const body = origins.bodies.get(guard.in); const refusal = body?.facts.refusals.find((one) => one.place.startByte === guard.ref.startByte); return body && refusal ? body.facts.calls.filter((call) => refusal.decidedBy.includes(call.key)).flatMap((call) => call.args.map((value) => ({ body, value }))) : []; });
  /** Where a check compared something, and nobody was shown to be refused for it. */
  const unsure: Look = { body: bodies[0]!, pins: new Map(), denied: { on: 'mark', at: -1 }, sure: false };
  for (let round = 0; grew && round < 20; round += 1) {
    grew = false;
    // The whole row, or the field that names a record in it. Its status or its text says nothing about whose it is.
    for (const { body, value } of handed) for (const origin of origins.resolve(body.id, value.root)) if (origin.kind === 'row' && (!origin.path.length || KEY.test(origin.path.at(-1)!) || LINK.test(origin.path.at(-1)!))) compared(origin, false);
    for (const { item } of evidence) for (const body of at(item.ref)) {
      for (const mark of [...body.facts.marks, ...body.facts.ties]) if (mark.place.startByte === item.ref.startByte && mark.on) for (const look of [...lookAt(body, 'mark', mark.place.startByte), unsure]) {
        if ('by' in mark && mark.by && !origins.resolve(body.id, mark.by, look.pins).every((one) => one.kind !== 'request' && one.kind !== 'row')) continue;
        for (const origin of origins.resolve(body.id, mark.on, look.pins)) compared(origin, look.sure);
      }
      // A refusal rests on this statement, so whatever chose its row was checked with it.
      for (const sql of body.facts.sql) if (sql.op === 'select' && sql.place.startByte === item.ref.startByte && sql.table !== null) for (const look of [...lookAt(body, 'row', sql.at), unsure]) {
        const slots = choosing(sql);
        const row = origins.rowName(body.id, sql.at, look.pins);
        if (!isHeld(row) && !holds(slots, slots.map((slot) => standing(body, sql.table!.toLowerCase(), slot, look.pins)))) continue;
        hold(row);
        slots.forEach((slot) => { if (slot.either === null && slot.inner === null) for (const origin of origins.resolve(body.id, slot.root, look.pins)) learn(origin, called(sql.table, slot.column!), look.sure); });
      }
    }
    // `row.owner_id === uid` in a helper, where this call hands over the id of who asks, whatever the helper calls it.
    for (const look of looks) if (look.denied.on === 'mark') for (const tie of look.body.facts.ties) {
      if (tie.place.startByte !== look.denied.at || holderOf(tie.field) === null) continue;
      const by = origins.resolve(look.body.id, tie.value.root, look.pins);
      if (by.length && by.every((one) => one.kind === 'asker')) for (const origin of origins.resolve(look.body.id, tie.on, look.pins)) compared(origin, look.sure);
    }
    for (const row of new Set([...selects.keys(), ...origins.pinned.keys()])) {
      const found = isHeld(row) ? null : origins.statement(row);
      if (found?.sql.op !== 'select') continue;
      const slots = choosing(found.sql);
      if (holds(slots, slots.map((slot) => standing(found.body, found.sql.table?.toLowerCase() ?? null, slot, origins.pinned.get(row)?.pins)))) hold(row);
    }
    for (const row of new Set([...held, ...maybe, ...origins.pinned.keys()])) if (isHeld(row) || maybe.has(row)) keysOf(row);
  }

  settledChecks = true;

  // --- Each change --------------------------------------------------------

  const hidden = trace.access.limits.filter((limit) => HIDDEN.test(limit));
  /** A refusal that reads a row and compares something this tool did not recognize could be the missing check. */
  const unread = (row: Origin[]): string[] => {
    const places = row.flatMap((origin) => { const found = origin.kind === 'row' ? origins.statement(origin.row) : null; return found ? [found] : []; });
    return places.length && bodies.some((body) => body.facts.refusals.some((refusal) => refusal.condition !== null && !NOTHING.test(refusal.condition) && refusal.reads.some((place) => places.some((found) => found.body === body && place.startByte <= found.sql.at && found.sql.at <= place.endByte)))) ? ['a refusal reads this row, and what it compares was not recognized'] : [];
  };
  /** The refusal rests on a function that compares a holder with something, so its `!found` is more than a record that is not there. */
  const comparesBehind = (guard: WorkflowTrace['guards'][number]): boolean => {
    const body = origins.bodies.get(guard.in);
    const refusal = body?.facts.refusals.find((one) => one.place.startByte === guard.ref.startByte);
    return [...(refusal?.decidedBy ?? []), ...(refusal?.inputs ?? [])].some((key) => (body!.targets.get(key) ?? []).some((edge) => edge.to !== null && (origins.bodies.get(edge.to)?.facts.ties.length ?? 0) > 0));
  };
  /** Somebody can be refused in this part of a function: there, or by an error of what it calls. */
  const refuses = (body: Body, part: Body['facts']['place'] | null, depth = 4): boolean => {
    const inside = (place: Body['facts']['place']): boolean => part === null || (part.startByte <= place.startByte && place.endByte <= part.endByte);
    return body.facts.refusals.some((one) => inside(one.place) && (part !== null || one.thrown) && one.shown.sure.length + one.shown.open.length > 0)
      || (depth > 0 && body.facts.calls.some((call) => inside(call.place) && (body.targets.get(call.key) ?? []).some((edge) => { const to = edge.to === null ? undefined : origins.bodies.get(edge.to); return to !== undefined && refuses(to, null, depth - 1); })));
  };
  /** The change stands in a `finally` or a `catch`, and what it follows holds a refusal. */
  const inFinally = (effect: WorkflowTrace['effects'][number]): boolean => bodies.some((body) => body.facts.finals.some(({ tried, after }) => [effect.ref, ...effect.chain].some((ref) => body.id.startsWith(`${ref.path}#`) && after.startByte <= ref.startByte && ref.endByte <= after.endByte) && refuses(body, tried)));
  // A token against forged requests, and the 404 of a record that is not there, say nothing about who may act on one that is.
  const doubtful = trace.guards.filter((guard) => guard.kind === 'authorization' && !/csrf/i.test(guard.condition ?? '') && !(guard.status === 404 && !guard.basis.length && NOTHING.test(guard.condition ?? '') && !comparesBehind(guard)));
  /** The row that an insert can change is found by something of who asks, or its holder is compared. */
  const mayChange = (body: Body, sql: SqlFactOf, table: string | null, given: Slot[]): boolean => {
    const tied = new Set(given.filter((slot) => TIES.includes(standing(body, table, slot).standing)).map((slot) => slot.column!));
    const { key, where } = sql.upsert!;
    if (key?.some((column) => tied.has(column))) return true;
    if (/\bOR\b/i.test(where)) return false;
    const slots = choosing(sql);
    return [...tied].some((column) => new RegExp(`\\b${column}\\s*=\\s*excluded\\.${column}\\b|\\bexcluded\\.${column}\\s*=\\s*(?:\\w+\\.)?${column}\\b`, 'i').test(where)) || holds(slots, slots.map((slot) => standing(body, table, slot)));
  };
  const rows = trace.effects.filter((effect) => effect.phase === 'handler' && (['insert', 'update', 'delete'].includes(effect.op) || (options.reads === true && effect.op === 'select'))).map((effect): RowTie => {
    const body = origins.bodies.get(effect.in);
    const sql = body?.facts.sql.find((one) => one.op === effect.op && one.place.startByte === effect.ref.startByte && (one.table?.toLowerCase() ?? null) === effect.target);
    const has = effect.target === null ? undefined : columns.get(effect.target);
    const own = [...(has ?? [])].some((column) => holderOf(column) !== null);
    const owned = own || (effect.target !== null && options.graph.tableKeys(effect.target).results.some((edge) => edge.kind === 'foreign-key' && edge.from === `table:${effect.target}` && edge.to !== null && [...(columns.get(edge.to.replace(/^table:/, '')) ?? [])].some((column) => holderOf(column))));
    const base = { effect: effect.id, op: effect.op, table: effect.target, owned, ref: effect.ref, checks: evidence.map(({ item }) => item.ref).filter((ref, i, all) => all.findIndex((other) => other.path === ref.path && other.startByte === ref.startByte) === i).slice(0, 6) };
    const part = (why: string): Lost => ({ kind: 'statement', why, ref: effect.ref, syntax: null });
    const unsettled = (why: string, kind?: Lost['kind']): RowTie => ({ ...base, verdict: 'unsettled', values: [], evidence: 'incomplete', open: [why], lost: [{ ...part(why), ...(kind ? { kind } : {}) }] });
    if (!body || !sql) return unsettled('the statement was not found again in its function', 'source');
    // What was read and then compared is held, whatever chose it.
    if (effect.op === 'select' && isHeld(`${body.id}@${sql.at}`)) return { ...base, verdict: 'held', values: choosing(sql).map((slot) => standing(body, effect.target, slot)), evidence: 'complete', open: [], lost: [] };
    if (sql.slots === null) return unsettled('the values of the statement are not written beside it');
    const given = sql.slots.filter((slot) => slot.use === 'insert' && slot.column !== null);
    const named = given.filter((slot) => holderOf(slot.column!) !== null);
    // A new row that names nobody belongs to whoever has the record that it points to.
    const parents = named.length ? [] : given.filter((slot) => LINK.test(slot.column!) && !ACTOR.test(slot.column!));
    const slots = effect.op === 'insert' ? (named.length ? named : parents) : choosing(sql);
    const values = slots.map((slot) => standing(body, effect.target, slot));
    const result = (verdict: RowVerdict, open: string[], lost: Lost[] = []): RowTie => ({ ...base, verdict, values, evidence: open.length ? 'incomplete' : 'complete', open: [...new Set(open)], lost });
    if (effect.op === 'insert' && sql.upsert && !mayChange(body, sql, effect.target, given)) { const why = `it can change a row that is already there under the same ${sql.upsert.key?.join(', ') || 'key'}, whose holder is not compared`; return result('unsettled', [why], [{ ...part(why), kind: 'identity' }]); }
    if (effect.op === 'insert' ? values.length > 0 && values.every((value) => TIES.includes(value.standing) || value.standing === 'fixed') && values.some((value) => TIES.includes(value.standing)) : holds(slots, values)) {
      // What needs no check, such as the id of who asks in the statement itself, holds there too.
      const alone = values.map((value) => (value.standing === 'checked' ? { ...value, standing: 'unknown' as const } : value));
      if (!(effect.op === 'insert' ? alone.every((value) => value.standing !== 'unknown') : holds(slots, alone)) && inFinally(effect)) { const why = 'it stands in a `finally` or a `catch`, which also runs after a refusal'; return result('unsettled', [why], [{ ...part(why), kind: 'branch' }]); }
      // Whom the new row belongs to is known. What else it points to may be somebody else's.
      const beside = effect.op !== 'insert' || !named.length ? [] : given.filter((slot) => !named.includes(slot) && LINK.test(slot.column!) && !ACTOR.test(slot.column!)).map((slot) => standing(body, effect.target, slot)).filter((value) => !TIES.includes(value.standing) && value.standing !== 'fixed');
      return result('held', beside.map((value) => `the new row also points to something by ${value.column}, and no check of that was shown`));
    }
    if (effect.op === 'insert' && !values.length) { const why = own ? 'the new row names nobody it belongs to' : 'the new row points to nothing that says whom it belongs to'; return result('unsettled', [why], [{ ...part(why), kind: 'identity' }]); }
    const lost = values.filter((value) => value.standing === 'unknown').map((value) => `${value.column}: ${value.from}`);
    const where = values.flatMap((value) => (value.standing === 'unknown' ? [value.lost ?? part(value.from)] : []));
    if (sql.unplaced > 0) { const why = 'a value goes into a part of the statement that is built at run time'; lost.push(why); where.push(part(why)); }
    // `created_at < ?` and `id NOT IN (?)` do not hold a row, but a value of the request in them does choose which rows go.
    const beside = effect.op === 'insert' ? [] : sql.slots.filter((slot) => slot.use === 'where' && !slots.includes(slot)).map((slot) => standing(body, effect.target, { ...slot, column: slot.column ?? 'a comparison' }));
    const chosen = values.some((value) => value.standing !== 'fixed') || beside.some((value) => !['fixed', 'new'].includes(value.standing));
    if (!lost.length && !values.some((value) => value.standing !== 'fixed')) for (const value of beside) if (value.standing === 'unknown') { lost.push(`${value.column}: ${value.from}`); where.push(value.lost ?? part(value.from)); }
    if (lost.length) return result('unsettled', lost, where);
    // `WHERE status = 'held' AND expires_at < ?` is upkeep of every row, for whoever asks.
    // A key that is always the same names one record, or none when it is null. Then this way may never run.
    if (effect.op !== 'insert' && !chosen) return result('no-value', slots.some((slot) => names(effect.target, slot.column!) !== null) ? ['a key gets a value that is written in the source, so this way may never run'] : []);
    const open = [...hidden, ...(sql.slots.some((slot) => slot.loose) ? ['a comparison in the statement does not have to match'] : []), ...(effect.partial || sql.partial ? ['a part of the statement is built at run time'] : []), ...(values.some((value) => value.some) ? ['a value is a checked one on some ways, and which way runs was not worked out'] : []), ...unread(slots.flatMap((slot) => origins.resolve(body.id, slot.root))),
      ...(doubtful.some((guard) => !guard.basis.length) ? ['an authorization refusal shows nothing that it compares'] : []),
      ...(doubtful.some((guard) => guard.basis.length && !guards.includes(guard)) ? ['an authorization refusal runs on some ways only, or after a write'] : [])];
    return result(tenant.length ? 'other-value' : role ? 'role-only' : 'no-check', open);
  });
  const weight = (row: RowTie): number => (row.evidence === 'complete' ? 0 : 10) + ['other-value', 'no-check'].indexOf(row.verdict);
  return { route: `${trace.entry.method} ${trace.entry.path}`, commit: trace.commit, rows, review: rows.filter((row) => row.owned && row.op !== 'select' && (row.verdict === 'other-value' || row.verdict === 'no-check')).sort((a, b) => weight(a) - weight(b)).map((row) => row.effect) };
}
