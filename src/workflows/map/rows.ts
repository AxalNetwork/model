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
import { firm, holderOf, tableColumns, TOKEN } from './isolation.ts';
import { Origins, originText, type Body, type Origin } from './origin.ts';
import type { SqlFactOf } from './source.ts';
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
export interface RowValue { column: string; standing: ValueStanding; /** Where the value comes from, in words. */ from: string }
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
/** `deals` and `deal`, `companies` and `company`. A venture, a company and a project are one record in StudioOS. */
const entity = (name: string): string => { const one = name.toLowerCase().replace(/ies$/, 'y').replace(/([^s])s$/, '$1'); return /^(?:venture|company|project)$/.test(one) ? 'project' : one; };
/** What a column names when it chooses a row of `table`: `id` of `deals` and `deal_id` elsewhere are both a deal. */
const names = (table: string | null, column: string): string | null => (KEY.test(column) ? (table === null ? null : entity(table)) : LINK.exec(column)?.[1] ? entity(LINK.exec(column)![1]!) : null);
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

  const parentsOf = new Map<string, string[]>();
  /** What a column names. `step_id` of a table whose foreign key goes to `formation_steps` names a formation step too. */
  const called = (table: string | null, column: string): string[] => {
    const name = names(table, column);
    if (name === null) return [];
    if (table === null || KEY.test(column)) return [name];
    const from = table.toLowerCase();
    const parents = parentsOf.get(from) ?? options.graph.tableKeys(from).results.flatMap((edge) => (edge.kind === 'foreign-key' && edge.from === `table:${from}` && edge.to !== null ? [entity(edge.to.replace(/^table:/, ''))] : []));
    parentsOf.set(from, parents);
    return [name, ...new Set(parents.filter((parent) => parent.endsWith(`_${name}`)))];
  };

  /** Values that a check compared, by what they name. Rows that a check or their own statement tied to the caller. */
  const checked = new Map<string, Set<string>>();
  const held = new Set<string>();
  /** Held rows that are known to exist, because a field of them was compared. */
  const seen = new Set<string>();
  /** Values and rows that were checked on some ways only. */
  const maybe = new Set<string>();
  let grew = true;
  const learn = (origin: Origin, what: string[]): void => {
    if (!what.length || !['request', 'row', 'result'].includes(origin.kind)) return;
    const text = originText(origin);
    if (origin.maybe) { if (!maybe.has(text)) { maybe.add(text); grew = true; } if (origin.kind === 'row') doubt(origin.row); return; }
    const known = checked.get(text) ?? checked.set(text, new Set()).get(text)!;
    for (const one of what) if (!known.has(one)) { known.add(one); grew = true; }
    // The row's own project is one that the caller may use, so the row is too.
    if (origin.kind === 'row' && origin.path.length) hold(origin.row, true);
  };
  const hold = (row: string, exists = false): void => { if (!held.has(row) || (exists && !seen.has(row))) { held.add(row); if (exists) seen.add(row); grew = true; } };
  const doubt = (row: string): void => { if (!maybe.has(row)) { maybe.add(row); grew = true; } };
  const compared = (origin: Origin): void => { if (origin.kind === 'row') { if (origin.maybe) doubt(origin.row); else hold(origin.row, true); } };
  /** The key of a held row finds the same row again. It counts only when a missing row ends the request. */
  const keysOf = (row: string): void => {
    const found = origins.statement(row);
    if (!found || found.sql.op !== 'select') return;
    if (!held.has(row)) { for (const slot of choosing(found.sql)) if (slot.either === null) for (const origin of origins.resolve(found.body.id, slot.value.root)) learn({ ...origin, maybe: true }, called(found.sql.table, slot.column!)); return; }
    if (!seen.has(row) && !found.body.facts.refusals.some((refusal) => refusal.reads.some((place) => place.startByte <= found.sql.at && found.sql.at <= place.endByte))) return;
    for (const slot of choosing(found.sql)) if (slot.either === null && slot.inner === null) for (const origin of origins.resolve(found.body.id, slot.value.root)) if (origin.kind !== 'row' || !origin.path.length || !held.has(origin.row)) learn(origin, called(found.sql.table, slot.column!));
  };
  const tablesOf = (row: string): string[] => { const found = origins.statement(row); return found ? found.body.facts.sql.filter((sql) => sql.at === found.sql.at && sql.table !== null).map((sql) => sql.table!.toLowerCase()) : []; };

  type Slot = NonNullable<SqlFactOf['slots']>[number];
  const standing = (body: Body, table: string | null, slot: Slot): RowValue => {
    const column = slot.column!;
    const what = called(slot.inner ?? table, column);
    const list = origins.resolve(body.id, slot.value.root).map((origin): RowValue => {
      const as = (value: ValueStanding, from = originText(origin)): RowValue => ({ column, standing: value, from });
      if (origin.kind === 'asker') return as(holderOf(column) !== null || what.includes('user') || column === 'email' ? 'asker' : 'unknown', 'who asks');
      if (origin.kind === 'made') return as('new', 'made by this request');
      if (origin.kind === 'literal' || origin.kind === 'config' || origin.kind === 'time') return as('fixed', origin.kind === 'time' ? 'the clock' : 'written in the source');
      if (origin.kind === 'unknown') return as('unknown', origin.why);
      if (origin.kind === 'request' && TOKEN.test(column)) return as('secret');
      const known = checked.get(originText(origin));
      if (known && what.some((one) => known.has(one))) return as('checked');
      if (maybe.has(originText(origin)) || (origin.kind === 'row' && maybe.has(origin.row) && !held.has(origin.row))) return as('unknown', 'checked on some ways only, or in one of several tables');
      if (origin.kind === 'row') {
        const found = origins.statement(origin.row);
        const field = origin.path.at(-1) ?? '';
        const place = found ? found.body.place(found.sql.place) : null;
        const from = `${field || 'a value'} of the row read at ${place ? `${place.path}:${place.startLine}` : 'an unknown place'}`;
        // What an insert returns is the row it has just made.
        if (found?.sql.op === 'insert' && (origin.path[0] === 'run()' || origin.path.length > 0)) return as('new', 'the row that this request made');
        if (held.has(origin.row)) {
          const same = field === column || tablesOf(origin.row).some((one) => called(one, field).some((name) => what.includes(name)));
          return as(same ? 'checked' : 'unknown', same ? from : `${from}, which names something else than ${column}`);
        }
        return as('row', from);
      }
      // `licence_id` and the key of `territory_licences` may be the same thing. Only a foreign key says so.
      if (known && [...known].some((name) => what.some((one) => name.endsWith(`_${one}`) || one.endsWith(`_${name}`)))) return as('unknown', `checked as the key of a ${[...known].join(' or ')}, which may be something else than ${column}`);
      return as(origin.kind === 'request' ? 'request' : 'unknown', origin.kind === 'request' ? originText(origin) : 'the result of a function that was not followed to its end');
    });
    // The value can be any of them, so the weakest counts.
    const order: ValueStanding[] = ['unknown', 'row', 'request', 'fixed', 'new', 'secret', 'checked', 'asker'];
    return list.sort((a, b) => order.indexOf(a.standing) - order.indexOf(b.standing))[0] ?? { column, standing: 'unknown', from: 'no value was found' };
  };
  const TIES: ValueStanding[] = ['asker', 'checked', 'secret', 'new'];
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
  const selects = [...new Map(bodies.flatMap((body) => body.facts.sql.filter((sql) => sql.op === 'select').map((sql) => [`${body.id}@${sql.at}`, { body, sql }]))).entries()];
  /** What a refusal hands to the check that decides it: `if (!canWrite(project, user)) return 403`. */
  const handed = tenant.flatMap((guard) => { const body = origins.bodies.get(guard.in); const refusal = body?.facts.refusals.find((one) => one.place.startByte === guard.ref.startByte); return body && refusal ? body.facts.calls.filter((call) => refusal.decidedBy.includes(call.key)).flatMap((call) => call.args.map((value) => ({ body, value }))) : []; });
  for (let round = 0; grew && round < 20; round += 1) {
    grew = false;
    // The whole row, or the field that names a record in it. Its status or its text says nothing about whose it is.
    for (const { body, value } of handed) for (const origin of origins.resolve(body.id, value.root)) if (origin.kind === 'row' && (!origin.path.length || KEY.test(origin.path.at(-1)!) || LINK.test(origin.path.at(-1)!))) compared(origin);
    for (const { item } of evidence) for (const body of at(item.ref)) {
      for (const mark of [...body.facts.marks, ...body.facts.ties]) if (mark.place.startByte === item.ref.startByte && mark.on && (!('by' in mark) || !mark.by || origins.resolve(body.id, mark.by).every((one) => one.kind !== 'request' && one.kind !== 'row'))) for (const origin of origins.resolve(body.id, mark.on)) compared(origin);
      // A refusal rests on this statement, so whatever chose its row was checked with it.
      for (const sql of body.facts.sql) if (sql.op === 'select' && sql.place.startByte === item.ref.startByte && sql.table !== null) {
        const slots = choosing(sql);
        const values = slots.map((slot) => standing(body, sql.table!.toLowerCase(), slot));
        if (!holds(slots, values) && !held.has(`${body.id}@${sql.at}`)) continue;
        hold(`${body.id}@${sql.at}`);
        slots.forEach((slot) => { if (slot.either === null && slot.inner === null) for (const origin of origins.resolve(body.id, slot.value.root)) learn(origin, called(sql.table, slot.column!)); });
      }
    }
    for (const [row, { body, sql }] of selects) {
      const slots = choosing(sql);
      if (!held.has(row) && holds(slots, slots.map((slot) => standing(body, sql.table?.toLowerCase() ?? null, slot)))) hold(row);
    }
    for (const row of [...held, ...maybe]) keysOf(row);
  }

  // --- Each change --------------------------------------------------------

  const hidden = trace.access.limits.filter((limit) => HIDDEN.test(limit));
  /** A refusal that reads a row and compares something this tool did not recognize could be the missing check. */
  const unread = (row: Origin[]): string[] => {
    const places = row.flatMap((origin) => { const found = origin.kind === 'row' ? origins.statement(origin.row) : null; return found ? [found] : []; });
    return places.length && bodies.some((body) => body.facts.refusals.some((refusal) => refusal.condition !== null && !NOTHING.test(refusal.condition) && refusal.reads.some((place) => places.some((found) => found.body === body && place.startByte <= found.sql.at && found.sql.at <= place.endByte)))) ? ['a refusal reads this row, and what it compares was not recognized'] : [];
  };
  // A token against forged requests, and the 404 of a record that is not there, say nothing about who may act on one that is.
  const doubtful = trace.guards.filter((guard) => guard.kind === 'authorization' && !/csrf/i.test(guard.condition ?? '') && !(guard.status === 404 && !guard.basis.length && NOTHING.test(guard.condition ?? '')));
  const rows = trace.effects.filter((effect) => effect.phase === 'handler' && (['insert', 'update', 'delete'].includes(effect.op) || (options.reads === true && effect.op === 'select'))).map((effect): RowTie => {
    const body = origins.bodies.get(effect.in);
    const sql = body?.facts.sql.find((one) => one.op === effect.op && one.place.startByte === effect.ref.startByte && (one.table?.toLowerCase() ?? null) === effect.target);
    const has = effect.target === null ? undefined : columns.get(effect.target);
    const own = [...(has ?? [])].some((column) => holderOf(column) !== null);
    const owned = own || (effect.target !== null && options.graph.tableKeys(effect.target).results.some((edge) => edge.kind === 'foreign-key' && edge.from === `table:${effect.target}` && edge.to !== null && [...(columns.get(edge.to.replace(/^table:/, '')) ?? [])].some((column) => holderOf(column))));
    const base = { effect: effect.id, op: effect.op, table: effect.target, owned, ref: effect.ref, checks: evidence.map(({ item }) => item.ref).filter((ref, i, all) => all.findIndex((other) => other.path === ref.path && other.startByte === ref.startByte) === i).slice(0, 6) };
    const unsettled = (why: string): RowTie => ({ ...base, verdict: 'unsettled', values: [], evidence: 'incomplete', open: [why] });
    if (!body || !sql) return unsettled('the statement was not found again in its function');
    // What was read and then compared is held, whatever chose it.
    if (effect.op === 'select' && held.has(`${body.id}@${sql.at}`)) return { ...base, verdict: 'held', values: choosing(sql).map((slot) => standing(body, effect.target, slot)), evidence: 'complete', open: [] };
    if (sql.slots === null) return unsettled('the values of the statement are not written beside it');
    const given = sql.slots.filter((slot) => slot.use === 'insert' && slot.column !== null);
    const named = given.filter((slot) => holderOf(slot.column!) !== null);
    // A new row that names nobody belongs to whoever has the record that it points to.
    const parents = named.length ? [] : given.filter((slot) => LINK.test(slot.column!));
    const slots = effect.op === 'insert' ? (named.length ? named : parents) : choosing(sql);
    const values = slots.map((slot) => standing(body, effect.target, slot));
    const result = (verdict: RowVerdict, open: string[]): RowTie => ({ ...base, verdict, values, evidence: open.length ? 'incomplete' : 'complete', open: [...new Set(open)] });
    if (effect.op === 'insert' ? values.length > 0 && values.every((value) => TIES.includes(value.standing) || value.standing === 'fixed') && values.some((value) => TIES.includes(value.standing)) : holds(slots, values)) return result('held', []);
    if (effect.op === 'insert' && !values.length) return result('unsettled', [own ? 'the new row names nobody it belongs to' : 'the new row points to nothing that says whom it belongs to']);
    const lost = values.filter((value) => value.standing === 'unknown').map((value) => `${value.column}: ${value.from}`);
    if (sql.unplaced > 0) lost.push('a value goes into a part of the statement that is built at run time');
    if (lost.length) return result('unsettled', lost);
    // `WHERE status = 'held' AND expires_at < ?` is upkeep of every row, for whoever asks.
    if (effect.op !== 'insert' && !values.some((value) => value.standing !== 'fixed')) return result('no-value', []);
    const open = [...hidden, ...(effect.partial || sql.partial ? ['a part of the statement is built at run time'] : []), ...unread(slots.flatMap((slot) => origins.resolve(body.id, slot.value.root))),
      ...(doubtful.some((guard) => !guard.basis.length) ? ['an authorization refusal shows nothing that it compares'] : []),
      ...(doubtful.some((guard) => guard.basis.length && !guards.includes(guard)) ? ['an authorization refusal runs on some ways only, or after a write'] : [])];
    return result(tenant.length ? 'other-value' : role ? 'role-only' : 'no-check', open);
  });
  const weight = (row: RowTie): number => (row.evidence === 'complete' ? 0 : 10) + ['other-value', 'no-check'].indexOf(row.verdict);
  return { route: `${trace.entry.method} ${trace.entry.path}`, commit: trace.commit, rows, review: rows.filter((row) => row.owned && row.op !== 'select' && (row.verdict === 'other-value' || row.verdict === 'no-check')).sort((a, b) => weight(a) - weight(b)).map((row) => row.effect) };
}
