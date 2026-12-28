/** Builds a technical brief from a request or an incident (#28, #29). Pure: equal input gives an equal digest. */
import { AxalError, digestOf } from '#shared';
import { compare, type SourceRef } from '../../mirror/index.ts';
import { rankTests, type Graph, type GraphEdge, type SymbolNode } from '../../graph/index.ts';
import { plan as makePlan, type Plan } from '../spec/index.ts';
import { BRIEF_SCHEMA, type BriefInput, type BriefSource, type BriefStep, type Dependency, type Reusable, type ReuseBasis, type Risk, type TechnicalBrief } from './contract.ts';
import { readIncident, recordOf } from './incident.ts';

const SHOWN = { sources: 40, symbols: 8, reuse: 15, tests: 20, risks: 20, dependencies: 40 };
const LIVE = new Set(['production', 'staged', 'preview']);
/** Words that say nothing about a subject. */
const COMMON = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'must', 'can', 'get', 'gets', 'set', 'add', 'new', 'make', 'one', 'all', 'has', 'have', 'not', 'one', 'load', 'list', 'create', 'update', 'use', 'show', 'when', 'its', 'are', 'who', 'which', 'more', 'than', 'returns', 'ids', 'uid', 'uids', 'api', 'post', 'put', 'patch', 'delete', 'repair', 'failure', 'release']);
const stem = (word: string): string => word.replace(/ies$/, 'y').replace(/(?<=[^s])s$/, '').replace(/ed$|ing$/, '');
const wordsOf = (text: string): Set<string> => new Set(text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).filter((word) => word.length > 2 && !COMMON.has(word)).map(stem));

const pathOf = (id: string): string => id.slice(0, id.indexOf('#'));
const folder = (path: string): string => path.slice(0, path.lastIndexOf('/') + 1);
const TEST = /(?:^|\/)tests?\/|\.(?:test|spec)\./;

class Reader {
  private readonly used = new Map<string, number>();
  private all: SymbolNode[] | null = null;
  private readonly graph: Graph;
  constructor(graph: Graph) { this.graph = graph; }
  functions(): SymbolNode[] { return this.all ??= (['function', 'class', 'variable'] as const).flatMap((kind) => this.graph.symbols(kind)).filter((node) => LIVE.has(node.status) && !TEST.test(node.ref.path)); }
  /** Files other than its own that use a symbol, tests left out. */
  users(id: string): number {
    const known = this.used.get(id);
    if (known !== undefined) return known;
    const count = new Set(this.graph.usersOf(id).results.filter((use) => !use.test && use.path !== pathOf(id)).map((use) => use.path)).size;
    this.used.set(id, count);
    return count;
  }
}

/** What the change could build on. Nothing here says that a component is right for it. */
function reusable(graph: Graph, reader: Reader, plan: Plan, writes: string[], creates: string[]): Reusable[] {
  const spec = plan.specification;
  const found = new Map<string, Reusable>();
  const nodes = new Map(reader.functions().map((node) => [node.id, node]));
  const rank: ReuseBasis[] = ['here', 'table', 'beside', 'name'];
  const add = (id: string, basis: ReuseBasis, why: string): void => {
    const node = nodes.get(id);
    if (!node || writes.includes(node.ref.path) && basis !== 'table') return;
    const known = found.get(id);
    if (!known || rank.indexOf(basis) < rank.indexOf(known.basis)) found.set(id, { name: node.name, path: node.ref.path, basis, why, usedByFiles: reader.users(id), ref: node.ref });
  };
  const called = (path: string): GraphEdge[] => graph.edgesOf(path).filter((edge) => edge.kind === 'calls' && edge.to !== null && edge.to.includes('#') && pathOf(edge.to) !== path);
  for (const path of writes) for (const edge of called(path)) add(edge.to!, 'here', `${path} calls it already`);
  for (const table of spec.migration.tables) for (const edge of graph.tableHistory(table).results) if ((edge.kind === 'reads' || edge.kind === 'writes') && edge.from.includes('#')) add(edge.from, 'table', `it ${edge.kind} ${table}`);
  // A new file has no calls yet. What most files of its folder call is how this code base does it.
  for (const place of new Set(creates.map(folder))) {
    const files = [...new Set(reader.functions().map((node) => node.ref.path).filter((path) => folder(path) === place))].sort(compare).slice(0, 300);
    const counts = new Map<string, number>();
    for (const file of files) for (const id of new Set(called(file).map((edge) => edge.to!))) counts.set(id, (counts.get(id) ?? 0) + 1);
    for (const [id, count] of counts) if (count >= Math.max(2, files.length / 10)) add(id, 'beside', `${count} files in ${place} call it`);
  }
  const wanted = wordsOf([spec.title, ...spec.behaviour.map((item) => item.text)].join(' '));
  for (const node of reader.functions()) if (node.exported) { const same = [...wordsOf(node.name)].filter((word) => wanted.has(word)); if (same.length >= 2) add(node.id, 'name', `its name has the words ${same.sort().join(', ')}; read it before you write something new`); }
  const sorted = [...found.values()].sort((a, b) => rank.indexOf(a.basis) - rank.indexOf(b.basis) || b.usedByFiles - a.usedByFiles || compare(a.path, b.path) || compare(a.name, b.name));
  // Every kind of basis keeps some room, so that many calls do not hide a component that may do the work already.
  const share = Math.ceil(SHOWN.reuse / rank.length);
  const first = rank.flatMap((basis) => sorted.filter((item) => item.basis === basis).slice(0, share));
  return [...first, ...sorted.filter((item) => !first.includes(item))].slice(0, SHOWN.reuse).sort((a, b) => sorted.indexOf(a) - sorted.indexOf(b));
}

export function technicalBrief(input: BriefInput): TechnicalBrief {
  const { graph, facts } = input;
  if ((input.request === undefined) === (input.from === undefined)) throw new AxalError('BRIEF_INPUT_INVALID', 'give a request or an incident, and not both');
  if (graph.info().commit !== facts.commit) throw new AxalError('BRIEF_COMMIT_MISMATCH', 'the graph is of another commit than the facts');
  const incident = input.from ? readIncident(input.from, facts) : null;
  const record = recordOf(input.from);
  const request = input.request ?? incident?.request ?? null;
  const finish = (body: Omit<TechnicalBrief, 'schemaVersion' | 'repository' | 'commit' | 'from' | 'incident' | 'requiresHumanReview' | 'digest'>): TechnicalBrief => {
    const all = { schemaVersion: BRIEF_SCHEMA, repository: facts.repository, commit: facts.commit, from: input.from ? 'incident' as const : 'request' as const, incident: incident?.basis ?? null, requiresHumanReview: true as const, ...body };
    // Times of reading do not change what the brief says.
    return { ...all, digest: digestOf({ ...all, plan: body.plan?.digest ?? null }) };
  };
  if (!request) return finish({ plan: null, sources: [], reuse: [], dependencies: [], risks: [], sequence: [], tests: { first: [], reached: 0, write: [], scope: 'full-suite' }, acceptance: [], rollback: incident!.rollback, verification: incident!.verification, unknowns: incident!.unknowns });

  const plan = makePlan({ request, facts, conventions: input.conventions, backlog: input.backlog, asOf: input.asOf, ...(input.maxAgeMs === undefined ? {} : { maxAgeMs: input.maxAgeMs }) });
  const spec = plan.specification;
  const reader = new Reader(graph);
  const of = (role: 'write' | 'create'): string[] => spec.affected.filter((entry) => entry.role === role && (role === 'create' || facts.file(entry.path))).map((entry) => entry.path);
  const writes = of('write');
  const creates = of('create');
  const unknowns = [...spec.unknowns, ...(incident?.unknowns ?? [])];

  const symbols = (path: string): BriefSource['symbols'] => reader.functions().filter((node) => node.ref.path === path).map((node) => ({ name: node.name, kind: node.kind, usedByFiles: reader.users(node.id), ref: node.ref })).sort((a, b) => b.usedByFiles - a.usedByFiles || a.ref.startByte - b.ref.startByte).slice(0, SHOWN.symbols);
  const sources: BriefSource[] = spec.affected.map((entry) => ({ path: entry.path, role: entry.role, why: entry.basis, ref: entry.ref, symbols: entry.role === 'write' ? symbols(entry.path) : [] }));
  // Paths that the diagnosis reaches are read, and never changed for that reason alone.
  for (const item of record?.affected ?? []) if (!sources.some((source) => source.path === item.path)) { const file = facts.file(item.path); if (file) sources.push({ path: item.path, role: 'read', why: item.why, ref: file.ref, symbols: [] }); }
  if (sources.length > SHOWN.sources) unknowns.push(`${sources.length - SHOWN.sources} more files that only have to be read are not listed.`);

  const dependencies = new Map<string, Dependency>();
  const need = (item: Dependency): void => { if (!dependencies.has(`${item.kind} ${item.name}`)) dependencies.set(`${item.kind} ${item.name}`, item); };
  for (const issue of spec.dependencies) need({ kind: 'issue', name: `#${issue.issue}`, why: `the request waits for it; it is ${issue.state}`, ref: null });
  for (const path of writes) for (const edge of graph.edgesOf(path)) {
    if (edge.kind === 'uses-binding' && edge.to) need({ kind: 'binding', name: edge.to.replace(/^binding:/, ''), why: `${path} uses it`, ref: edge.ref });
    if ((edge.kind === 'reads' || edge.kind === 'writes') && edge.to) need({ kind: 'table', name: edge.to.replace(/^table:/, ''), why: `${path} ${edge.kind} it`, ref: edge.ref });
    if (edge.kind === 'imports' && edge.resolution === 'external' && !edge.label.startsWith('node:')) need({ kind: 'package', name: edge.label, why: `${path} imports it`, ref: edge.ref });
  }

  const risks: Risk[] = [...(incident?.risks ?? []), ...spec.risk.reasons.map((text) => ({ text, basis: 'plan' as const, ref: null }))];
  for (const source of sources) for (const symbol of source.symbols) if (symbol.usedByFiles > 0) risks.push({ text: `${symbol.name} in ${source.path} is used by ${symbol.usedByFiles} other file${symbol.usedByFiles > 1 ? 's' : ''}. Keep its signature, or change them with it.`, basis: 'used-elsewhere', ref: symbol.ref });
  for (const report of input.isolation ?? []) for (const id of report.review) { const row = report.rows.find((item) => item.effect === id)!; if (row.op !== 'select') risks.push({ text: `${report.route}: not settled ${row.question}.`, basis: 'isolation', ref: row.ref }); }
  if (risks.length > SHOWN.risks) unknowns.push(`${risks.length - SHOWN.risks} more risks are not listed.`);

  const code = writes.filter((path) => !TEST.test(path));
  const ranking = code.length ? rankTests(graph, code.map((path) => ({ path, change: 'modified' as const })), { ...(input.observed ? { observed: input.observed } : {}), ...(input.scans ? { scans: input.scans } : {}) }) : null;
  const first: TechnicalBrief['tests']['first'] = (ranking?.first ?? []).slice(0, SHOWN.tests).map((item) => ({ path: item.path, evidence: item.evidence, why: item.reasons[0]!.text, ref: item.reasons[0]!.chain.at(-1)?.ref ?? null }));
  for (const gap of ranking?.gaps ?? []) if (!unknowns.some((text) => text.includes(gap.reason))) unknowns.push(`Tests that may be missing from the order: ${gap.reason} (${gap.count}).`);
  const write = [...spec.tests.required.filter((item) => item.kind === 'new').map((item) => (/^Observes /.test(item.name) ? `${item.name}: ${item.reason}` : item.name))];

  const reuse = reusable(graph, reader, plan, writes, creates);
  const text = new Map(spec.acceptance.map((item) => [item.id, item.text]));
  const undo = (id: string): string => (id === 'migration' ? spec.migration.reversal.join(' ') : ['locate', 'reproduce', 'characterise', 'review'].includes(id) ? 'Nothing to undo: no product code changes.' : 'Revert its commit. Undo the steps after it first.');
  const sequence: BriefStep[] = spec.steps.map((step): BriefStep => {
    const at = sources.filter((source) => step.paths.includes(source.path));
    const read = at.flatMap((source) => [...source.symbols.slice(0, 3).map((symbol) => symbol.ref), ...(source.symbols.length || !source.ref ? [] : [source.ref])]);
    const fixes = (record?.fixes ?? []).filter((fix) => { const cause = record!.causes.find((item) => item.id === fix.cause); return cause?.status === 'supported' && cause.paths.some((path) => step.paths.includes(path)); }).map(({ what, kind, risk, at: ref }) => ({ what, kind, risk, at: ref }));
    const reproduce: SourceRef[] = step.id === 'reproduce' ? (record?.symptoms ?? []).flatMap((item) => (item.place ? [item.place] : [])) : [];
    return { id: step.id, title: step.title, paths: step.paths, dependsOn: step.dependsOn, wave: step.wave, read: [...reproduce, ...read].slice(0, 12), fixes, proof: step.doneWhen.map((id) => text.get(id) ?? id), undo: undo(step.id) };
  });

  return finish({
    plan, reuse, sequence,
    sources: sources.slice(0, SHOWN.sources),
    dependencies: [...dependencies.values()].slice(0, SHOWN.dependencies),
    risks: risks.slice(0, SHOWN.risks),
    tests: { first, reached: ranking?.first.length ?? 0, write, scope: 'full-suite' },
    acceptance: spec.acceptance.map(({ id, text: said, checkedBy }) => ({ id, text: said, checkedBy })),
    rollback: [...(incident?.rollback ?? []), ...spec.reversal],
    verification: [...(incident?.verification ?? []), ...(spec.migration.need === 'required' ? ['The migration is in the ledger of the database, and the present Worker still answers.'] : []), 'Every affected host reports the commit that holds the change.', ...(incident ? [] : spec.behaviour.filter((item) => item.testable).map((item) => `Seen on the live product by a person: ${item.text}`))],
    unknowns: [...new Set(unknowns)],
  });
}
