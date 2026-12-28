/**
 * The row ties of every changing endpoint, in parts that can run side by side (#27). The report gives counts by
 * part of the platform. It names no route unless it is asked to, because "no check was found" about a public list
 * of routes reads as an accusation, and this tool cannot support one.
 */
import { AxalError } from '#shared';
import type { Graph } from '../../graph/index.ts';
import { DOMAINS, domainOf, type Domain } from './domains.ts';
import { rowTies, type RowTie, type RowVerdict } from './rows.ts';
import { traceWorkflow, type BlobReader } from './trace.ts';
import { UNREAD_KINDS } from './values.ts';

export const SWEEP_SCHEMA = 'axal.row-sweep/1';
const CHANGING = ['POST', 'PUT', 'PATCH', 'DELETE'];
export const VERDICTS = ['held', 'no-value', 'role-only', 'other-value', 'no-check', 'unsettled'] as const satisfies readonly RowVerdict[];
/** Columns that say how far something has come or what somebody may do. */
const STATE = /^(?:\w+_)?(?:status|state|stage|role|licence|decision|approved_at|approved_by|signed_at|revoked_at|published_at|closed_at|settled_at|paid_at|verified_at)$/;

export interface SweepRow { method: string; path: string; domain: Domain; op: RowTie['op']; table: string | null; verdict: RowVerdict; evidence: RowTie['evidence']; owned: boolean; /** It sets a status, a stage, a role or a date of approval. */ state: boolean; open: string[]; /** Why it is `unsettled`: the kind, the reason, the expression in the tree and its place. */ lost: { kind: string; why: string; syntax: string | null; at: string | null }[]; where: string }
export interface Sweep { schemaVersion: typeof SWEEP_SCHEMA; repository: string; commit: string; graphDigest: string; parts: number[]; of: number; routes: number; /** Routes that change no table that was found. */ still: number; rows: SweepRow[]; failed: { method: string; path: string; code: string }[] }

export async function sweepRows(options: { graph: Graph; source: BlobReader; part?: number; of?: number; limit?: number; onRoute?: (done: number, all: number) => void }): Promise<Sweep> {
  const { graph, source, part = 0, of = 1 } = options;
  if (!(Number.isInteger(of) && of > 0 && Number.isInteger(part) && part >= 0 && part < of)) throw new AxalError('SWEEP_PART', `${part}/${of} is not a part`);
  const all = [...new Map(graph.endpoints('/', 1_000_000).results.filter((one) => CHANGING.includes(one.method) && !/[*{]/.test(one.path)).map((one) => [`${one.method} ${one.path}`, one])).values()]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.method < b.method ? -1 : 1)).filter((_, i) => i % of === part).slice(0, options.limit);
  const info = graph.info();
  const out: Sweep = { schemaVersion: SWEEP_SCHEMA, repository: info.repository, commit: info.commit, graphDigest: info.digest, parts: [part], of, routes: all.length, still: 0, rows: [], failed: [] };
  for (const [i, { method, path }] of all.entries()) {
    try {
      const trace = await traceWorkflow({ method, path }, { graph, source });
      const { rows } = await rowTies(trace, { graph, source });
      if (!rows.length) out.still += 1;
      const sets = new Map(trace.effects.map((effect) => [effect.id, effect.set]));
      for (const row of rows) out.rows.push({ method, path, domain: domainOf(path), op: row.op, table: row.table, verdict: row.verdict, evidence: row.evidence, owned: row.owned, state: row.op === 'update' && (sets.get(row.effect) ?? []).some((column) => STATE.test(column)), open: row.open, lost: row.lost.map((one) => ({ kind: one.kind, why: one.why, syntax: one.syntax, at: one.ref && `${one.ref.path}:${one.ref.startLine}` })), where: `${row.ref.path}:${row.ref.startLine}` });
    } catch (error) { if (!(error instanceof AxalError)) throw error; out.failed.push({ method, path, code: error.code }); }
    options.onRoute?.(i + 1, all.length);
  }
  return out;
}

export function joinSweeps(parts: readonly Sweep[]): Sweep {
  const [first] = parts;
  if (!first) throw new AxalError('SWEEP_EMPTY', 'no part was given');
  if (!parts.every((part) => part.schemaVersion === SWEEP_SCHEMA && (['repository', 'commit', 'graphDigest', 'of'] as const).every((key) => part[key] === first[key]))) throw new AxalError('SWEEP_MIXED', 'the parts come from different commits or graphs');
  const held = parts.flatMap((part) => part.parts).sort((a, b) => a - b);
  if (held.length !== first.of || held.some((part, i) => part !== i)) throw new AxalError('SWEEP_INCOMPLETE', `parts ${held.join(', ')} of ${first.of}`);
  const order = (a: { path: string; method: string }, b: { path: string; method: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.method < b.method ? -1 : a.method > b.method ? 1 : 0);
  const sum = (key: 'routes' | 'still'): number => parts.reduce((total, part) => total + part[key], 0);
  return { ...first, parts: held, routes: sum('routes'), still: sum('still'), rows: parts.flatMap((part) => part.rows).sort(order), failed: parts.flatMap((part) => part.failed).sort(order) };
}

/** One statement that several routes run is one place in the source, with the weakest verdict that a route gave it. */
export function places(rows: readonly SweepRow[]): SweepRow[] {
  const weight = (row: SweepRow): number => ['no-check', 'other-value', 'role-only', 'unsettled', 'no-value', 'held'].indexOf(row.verdict) * 2 + (row.evidence === 'complete' ? 0 : 1);
  const found = new Map<string, SweepRow>();
  for (const row of rows) { const key = `${row.where} ${row.op} ${row.table}`; const known = found.get(key); if (!known || weight(row) < weight(known)) found.set(key, row); }
  return [...found.values()];
}

export function renderSweep(sweep: Sweep, options: { lists?: boolean } = {}): string {
  const changing = sweep.rows.filter((row) => row.op !== 'insert');
  const cell = (rows: readonly SweepRow[], verdict: RowVerdict): number => rows.filter((row) => row.verdict === verdict).length;
  const line = (name: string, rows: readonly SweepRow[]): string => `| ${name} | ${rows.length} | ${VERDICTS.map((verdict) => cell(rows, verdict)).join(' | ')} |`;
  const table = (title: string, rows: [string, SweepRow[]][]): string[] => [`| ${title} | All | ${VERDICTS.map((verdict) => `\`${verdict}\``).join(' | ')} |`, `| --- |${' ---: |'.repeat(VERDICTS.length + 1)}`, ...rows.filter(([, list]) => list.length).map(([name, list]) => line(name, list)), ''];
  const reasons = new Map<string, number>();
  for (const row of changing) for (const what of new Set(row.open.map((one) => one.replace(/^\w+: /, '').replace(/^.* of the row read at \S+/, 'a field of a row').replace(/the name \w+ is/, 'a name is').replace(/^(the context value) .*/, '$1').replace(/^\w+ is given by a caller/, 'a value is given by a caller').replace(/a field \S+ that/, 'a field that')))) reasons.set(what, (reasons.get(what) ?? 0) + 1);
  const lost = changing.filter((row) => row.verdict === 'unsettled');
  const kinds = UNREAD_KINDS.filter((kind) => lost.some((row) => row.lost.some((one) => one.kind === kind)));
  const by = (rows: readonly SweepRow[]): string => kinds.map((kind) => rows.filter((row) => row.lost.some((one) => one.kind === kind)).length).join(' | ');
  const weak = (row: SweepRow): boolean => row.verdict === 'other-value' || row.verdict === 'no-check';
  const complete = changing.filter((row) => weak(row) && row.owned && row.evidence === 'complete');
  return [
    `# Which rows a change reaches (${sweep.repository} at ${sweep.commit})`, '',
    `Graph \`${sweep.graphDigest}\`. Every endpoint that is mounted and changes something: ${sweep.routes}, of which ${sweep.still} change no table that was found and ${sweep.failed.length} could not be traced.`, '',
    'Each number is one update or delete of one endpoint. A statement in a shared function counts for each endpoint that runs it. **No row of this table is a finding about the product.**', '',
    ...table('Part of the platform', [...DOMAINS.map((domain): [string, SweepRow[]] => [domain, changing.filter((row) => row.domain === domain)]), ['**All updates and deletes**', changing]]),
    ...table('Kind', [['Sets a status, stage, role or approval', changing.filter((row) => row.state)], ['Table that belongs to somebody', changing.filter((row) => row.owned)], ['Different places in the source', places(changing)], ['New rows, by whom they name', sweep.rows.filter((row) => row.op === 'insert')]]),
    '## Definite and incomplete', '',
    `Of the ${changing.filter((row) => weak(row) && row.owned).length} changes of an owned row with \`other-value\` or \`no-check\`, ${complete.length} have complete evidence, at ${places(complete).length} places. For the rest something was left unread that could hold the check:`, '',
    '| Left unread | Updates and deletes |', '| --- | ---: |', ...[...reasons].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 14).map(([what, count]) => `| ${what} | ${count} |`), '',
    '## Why a value was not followed', '',
    `Each number is an \`unsettled\` update or delete with a reason of that kind. One can have several. [What the kinds mean](VALUES.md).`, '',
    ...(kinds.length ? [`| Part of the platform | All | ${kinds.map((kind) => `\`${kind}\``).join(' | ')} |`, `| --- |${' ---: |'.repeat(kinds.length + 1)}`,
      ...[...DOMAINS.map((domain): [string, SweepRow[]] => [domain, lost.filter((row) => row.domain === domain)]), ['**All**', lost] as [string, SweepRow[]]].filter(([, rows]) => rows.length).map(([name, rows]) => `| ${name} | ${rows.length} | ${by(rows)} |`), ''] : ['There is none.', '']),
    ...(options.lists ? ['## To read first', '', ...complete.map((row) => `- ${row.method} ${row.path}: ${row.op} ${row.table}, ${row.verdict}, ${row.where}`), ''] : []),
  ].join('\n');
}
