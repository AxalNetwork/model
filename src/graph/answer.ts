/**
 * Answers fixed forms of engineering questions from the graph.
 *
 * There is no model here: a question either matches a form or it is refused with
 * the forms that exist. Each statement cites one place in one commit. "None
 * found" is an answer only when nothing unknown could hide a result.
 */
import { digestOf } from '#shared';
import type { CommitSha, Digest, SourceRef } from '../mirror/index.ts';
import type { GraphEdge, GraphQueries, QueryResult, SymbolNode } from './contract.ts';
import { recommendTests } from './recommend.ts';

export const ANSWER_SCHEMA = 'axal.engineering-answer/1' as const;
export interface Statement { text: string; /** Symbol the place belongs to, when it is one. */ symbol: string | null; evidence: SourceRef }
export interface EngineeringAnswer {
  schemaVersion: typeof ANSWER_SCHEMA;
  question: string;
  form: string | null;
  source: string;
  commit: CommitSha;
  /** `none-found`: nothing exists. `inconclusive`: nothing was found, and something unknown could hide it. `unsupported`: no form matches. */
  status: 'answered' | 'ambiguous' | 'none-found' | 'inconclusive' | 'unsupported';
  statements: Statement[];
  completeness: { level: 'complete' | 'partial'; missing: { reason: string; count: number; examples: SourceRef[] }[]; truncated: boolean };
  digest: Digest;
}
/** Answers "what does this route check", which needs more than the graph. `src/workflows/map` has one. */
export type RouteChecks = (method: string, path: string) => Promise<{ statements: Statement[]; missing: EngineeringAnswer['completeness']['missing'] }>;
/** Answers "follow this request from the page to the tests". `src/workflows/map` has one too. */
export type RequestChain = RouteChecks;
export interface AnswerOptions { checks?: RouteChecks; chain?: RequestChain }
type Part = Pick<QueryResult<unknown>, 'gaps' | 'truncated'> & { outcome?: QueryResult<unknown>['outcome']; statements: Statement[] };

const NAME = "[`'\"]?([\\w$.#/~:@ -]+?)[`'\"]?";
const METHOD = '(GET|POST|PUT|PATCH|DELETE)\\s+(/\\S*?)';
interface Form { id: string; example: string; pattern: RegExp; run(graph: GraphQueries, match: string[], options: AnswerOptions): Part | Promise<Part> }
const say = (edge: GraphEdge, text: string): Statement => ({ text, symbol: edge.from.includes('#') ? edge.from : null, evidence: edge.ref });
const from = <T>(result: QueryResult<T>, map: (item: T) => Statement): Part => ({ gaps: result.gaps, truncated: result.truncated, outcome: result.outcome, statements: result.results.map(map) });
const define = (node: SymbolNode): Statement => ({ text: `${node.kind} ${node.qualifiedName} is defined in ${node.ref.path}${node.status === 'production' ? '' : ` (${node.status})`}`, symbol: node.id, evidence: node.ref });

/** Runs a query for the one symbol a name means. Two meanings are a choice for the person who asks. */
function withSymbol(graph: GraphQueries, name: string, run: (id: string) => Part): Part {
  const at = name.indexOf('#');
  const plain = at < 0 ? name : name.slice(at + 1);
  const found = graph.definition({ name: plain, ...(at < 0 ? {} : { path: name.slice(0, at) }) });
  if (found.results.length !== 1) return { ...from(found, define), outcome: found.results.length ? 'ambiguous' : 'not-found' };
  return run(found.results[0]!.id);
}

const FORMS: Form[] = [
  { id: 'route-checks', example: 'what does POST /api/x check', pattern: new RegExp(`^(?:what|who) (?:does|may call|can call|guards|protects) ${METHOD}(?: check| require| refuse)?$`, 'i'),
    run: async (graph, [method, path], { checks }) => {
      const route = graph.route(method!, path!);
      if (!route.results.length || !checks) return { gaps: [...route.gaps, ...(checks ? [] : [{ reason: 'the workflow tracer is not connected, so the checks were not read', count: 1, examples: [] }])], truncated: false, outcome: 'not-found', statements: [] };
      const { statements, missing } = await checks(method!, path!);
      return { gaps: missing, truncated: false, statements };
    } },
  { id: 'evidence-chain', example: 'follow POST /api/x from the page to the tests', pattern: new RegExp(`^(?:follow|trace|explain) ${METHOD}(?: from (?:the )?(?:page|frontend|react) to (?:the )?(?:tests?|database))?$`, 'i'),
    run: async (graph, [method, path], { chain }) => {
      const route = graph.route(method!, path!);
      if (!route.results.length || !chain) return { gaps: [...route.gaps, ...(chain ? [] : [{ reason: 'the workflow tracer is not connected, so the request was not followed', count: 1, examples: [] }])], truncated: false, outcome: 'not-found', statements: [] };
      const { statements, missing } = await chain(method!, path!);
      return { gaps: missing, truncated: missing.some((gap) => /limit|left out|time ran out/.test(gap.reason)), statements };
    } },
  { id: 'route', example: 'which route serves GET /api/x', pattern: new RegExp(`^(?:which|what) (?:route|handler|code) (?:serves|answers|handles) ${METHOD}$`, 'i'),
    run: (graph, [method, path]) => { const result = graph.route(method!, path!); return from(result, (view) => ({ text: `${view.path} is answered by ${view.route.qualifiedName}, behind ${view.middleware.length} middleware`, symbol: view.route.id, evidence: view.route.ref })); } },
  { id: 'route-callers', example: 'which pages call POST /api/x', pattern: new RegExp(`^(?:which|what) (?:pages?|frontend|components?|code)(?: code)? (?:calls?|requests?|uses?) ${METHOD}$`, 'i'),
    run: (graph, [method, path]) => { const result = graph.route(method!, path!); return { ...from(result, () => ({}) as Statement), outcome: undefined!, statements: result.results.flatMap((view) => view.callers).map((edge) => say(edge, `${edge.from} sends ${method!.toUpperCase()} ${edge.label}`)) }; } },
  { id: 'definition', example: 'where is requireAuth defined', pattern: new RegExp(`^where is ${NAME}(?: defined| declared)?$`, 'i'), run: (graph, [name]) => from(graph.definition(name!.includes('#') ? { path: name!.split('#')[0]!, name: name!.slice(name!.indexOf('#') + 1) } : { name: name! }), define) },
  { id: 'callers', example: 'who calls requireAuth', pattern: new RegExp(`^(?:who|what) calls ${NAME}$`, 'i'), run: (graph, [name]) => withSymbol(graph, name!, (id) => from(graph.callers(id), (edge) => say(edge, `${edge.from} calls ${id}`))) },
  { id: 'references', example: 'what uses requireAuth', pattern: new RegExp(`^(?:who|what) (?:uses|references) ${NAME}$`, 'i'), run: (graph, [name]) => withSymbol(graph, name!, (id) => from(graph.references(id), (edge) => say(edge, `${edge.from} ${edge.kind} ${id}`))) },
  { id: 'tests', example: 'which tests cover path/to/file.ts', pattern: new RegExp(`^(?:which|what) tests (?:cover|reach|apply to|should i run for) ${NAME}$`, 'i'),
    run: (graph, [path]) => { const answer = recommendTests(graph, [{ path: path!, change: 'modified' }]); return { gaps: [...answer.gaps, ...(answer.scope === 'full-suite' ? answer.because.map((reason) => ({ reason: `run the full suite: ${reason}`, count: 1, examples: [] })) : [])], truncated: false, statements: answer.run.flatMap((test) => (test.ref ? [{ text: `${test.path} ${test.reason}`, symbol: null, evidence: test.ref }] : [])) }; } },
  { id: 'impact', example: 'what breaks if path/to/file.ts changes', pattern: new RegExp(`^what (?:breaks|is affected|could break) (?:if|when) ${NAME} changes$`, 'i'), run: (graph, [path]) => { const result = graph.impactedFiles([path!]); return from({ ...result, results: result.results.filter((file) => file.via.length) }, (file) => ({ text: `${file.path} is ${file.distance} step${file.distance === 1 ? '' : 's'} away, by ${file.via.at(-1)!.edge}`, symbol: null, evidence: file.via.at(-1)!.ref })); } },
  { id: 'decisions', example: 'which decisions cover path/to/file.ts', pattern: new RegExp(`^(?:which|what) decisions (?:cover|name|apply to|explain) ${NAME}$`, 'i'), run: (graph, [path]) => from(graph.decisions(path!), (edge) => say(edge, `${edge.from} ${edge.kind} ${edge.to ?? edge.label}`)) },
  { id: 'table-keys', example: 'which keys does table projects have', pattern: /^(?:which|what) (?:keys|constraints|foreign keys) does (?:the )?table [`'"]?(\w+)[`'"]? have$/i, run: (graph, [table]) => from(graph.tableKeys(table!), (edge) => say(edge, `${edge.kind} on ${edge.from.slice(6)} ${edge.label}${edge.kind === 'foreign-key' ? ` to ${edge.to?.slice(6) ?? 'an unknown table'}` : ''}`)) },
  { id: 'table', example: 'which code writes table projects', pattern: /^(?:which|what) (code|migrations?) (?:writes?|reads?|changes?|creates?|uses?) (?:the )?table [`'"]?(\w+)[`'"]?$/i,
    run: (graph, [who, table]) => { const result = graph.tableHistory(table!); const ddl = /^migration/i.test(who!); return from({ ...result, outcome: undefined as never, results: result.results.filter((edge) => ['creates', 'alters', 'drops'].includes(edge.kind) === ddl) }, (edge) => say(edge, `${edge.from} ${edge.kind} ${table!.toLowerCase()}`)); } },
  { id: 'tool', example: 'what does tool mail_draft require', pattern: new RegExp(`^what does (?:the )?tool ${NAME} (?:require|need)$`, 'i'), run: (graph, [name]) => { const result = graph.tools(name!); return { ...from(result, () => ({}) as Statement), statements: result.results.flatMap((view) => (view.requires.length ? view.requires.map((edge) => say(edge, `${view.tool.name} declares ${edge.to ?? edge.label}`)) : [{ text: `${view.tool.name} declares no scope or access level`, symbol: view.tool.id, evidence: view.tool.ref }])) }; } },
];
export const QUESTION_FORMS: readonly { id: string; example: string }[] = FORMS.map(({ id, example }) => ({ id, example }));

export async function answerQuestion(graph: GraphQueries, question: string, options: AnswerOptions = {}): Promise<EngineeringAnswer> {
  const info = graph.info();
  const text = question.slice(0, 500).replace(/\s+/g, ' ').trim().replace(/[?.]+$/, '');
  const finish = (form: string | null, status: EngineeringAnswer['status'], part: Part): EngineeringAnswer => {
    const missing = part.gaps.filter((gap, index) => part.gaps.findIndex((other) => other.reason === gap.reason) === index);
    const body: Omit<EngineeringAnswer, 'digest'> = { schemaVersion: ANSWER_SCHEMA, question: text, form, source: info.repository, commit: info.commit, status, statements: part.statements, completeness: { level: missing.length || part.truncated ? 'partial' : 'complete', missing, truncated: part.truncated } };
    return { ...body, digest: digestOf(body) };
  };
  for (const form of FORMS) {
    const match = form.pattern.exec(text);
    if (!match) continue;
    let part: Part;
    try { part = await form.run(graph, match.slice(1), options); } catch (error) {
      if ((error as { code?: string }).code !== 'GRAPH_PATH_UNKNOWN') throw error;
      part = { gaps: [{ reason: 'the path is not in the tree at this commit', count: 1, examples: [] }], truncated: false, statements: [] };
    }
    return finish(form.id, part.outcome === 'ambiguous' ? 'ambiguous' : part.statements.length ? 'answered' : part.gaps.length ? 'inconclusive' : 'none-found', part);
  }
  return finish(null, 'unsupported', { gaps: [{ reason: `no question form matches. Forms: ${FORMS.map((form) => form.example).join('; ')}`, count: 1, examples: [] }], truncated: false, statements: [] });
}
