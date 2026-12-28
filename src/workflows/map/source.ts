/**
 * What one function's own text says about refusing, writing and calling out.
 *
 * Read from the syntax tree of one file. Nothing is inferred from a name alone:
 * a refusal needs an HTTP error status or an `ok: false` result in the source,
 * and a decision needs a condition that returns or throws it.
 */
import ts from 'typescript';
import { sqlClauses, sqlSlots, type SqlClause, type SqlSlot } from '../../graph/index.ts';

/** `startByte-endByte` of a call, the key that joins the tree with the graph's `calls` edges. */
export type CallKey = string;
export interface Place { startLine: number; endLine: number; startByte: number; endByte: number }

export interface RefusalFact {
  /** Null when the status is computed, or is chosen by the function that `via` names. */
  status: number | null;
  code: string | null;
  /** The test that leads here, as written and shortened. Null when nothing guards it. */
  condition: string | null;
  /** Part of the test is only about what the caller sends, as in `if (body.strict && !allowed)`. A request without it never meets the refusal. */
  avoidable: boolean;
  /** Calls whose result the condition reads, directly or through a constant. */
  decidedBy: CallKey[];
  /** Those of them that are written in the condition itself. */
  direct: CallKey[];
  /** Calls whose result is passed to those. They matter only when the deciding call is not in the repository. */
  inputs: CallKey[];
  /** Calls that build the refusal, when its status is not written here. */
  via: CallKey[];
  /** Reason codes passed to those calls, as in `bad(c, 'reason_required')`. */
  codes: Record<CallKey, string>;
  /** The text of a plain `throw new Error('…')`, or `#NAME` for a constant. An error handler gives it a status. */
  message: string | null;
  thrown: boolean;
  /** Values of this function that the condition reads, where they were made. */
  reads: Place[];
  /** The class of a thrown error, or `Response` for a thrown answer. */
  made: string | null;
  /** As for a call. */
  caught: boolean;
  resumes: boolean;
  catchers: CallKey[];
  /** Start of the `return` that gives it, or null when it is thrown. */
  returnedAt: number | null;
  place: Place;
}
export interface CallFact { key: CallKey; /** The parameter that is called, as in `gate(row, user)`. */ param: string | null; args: ValueFact[]; /** Plain text arguments, null for any other. */ words: (string | null)[]; text: string; conditional: boolean; /** Inside a `try` whose `catch` answers or swallows by itself. */ caught: boolean; /** One of those catches lets the function go on, so what follows can still run. */ resumes: boolean; /** Functions that each enclosing `catch` hands the error to, innermost first. */ catchers: CallKey[]; /** It calls a function that this one was given. */ handed: boolean; /** Nobody waits for the result, so a rejected promise refuses nothing. */ floating: boolean; /** The caller returns this result, or a value read from it. */ returned: boolean; place: Place }
/**
 * The place a value was first given, inside one function. `path` is what is read from it, as in `row.project.id`.
 * `sql` is a row that a statement found, named by the start of its text. `either` holds every value a name can have.
 */
export type Root =
  /** `made` is a new key, as from `crypto.randomUUID()`. `time` is the clock, which chooses no particular row. */
  | { from: 'asker' | 'literal' | 'made' | 'time' }
  /** A binding or a setting of the Worker: `env.DB`. */
  | { from: 'config'; name: string }
  | { from: 'request'; name: string }
  | { from: 'context'; name: string; path: string[] }
  | { from: 'param'; index: number; path: string[] }
  | { from: 'call'; key: CallKey; path: string[] }
  | { from: 'sql'; at: number; path: string[] }
  | { from: 'object'; fields: Record<string, Root> }
  | { from: 'either'; of: Root[] }
  | { from: 'unknown'; why: string };
/** Where a value comes from: the person who asks, a parameter of this function, or one call. */
export interface ValueFact { asker: boolean; param: string | null; call: CallKey | null; /** Start of the name itself, when the value is only a name. */ name: number | null; root: Root }
/** A record's holder compared with a value whose origin is not written in the comparison. */
export interface TieFact { field: string; name: 'person' | 'project' | 'sponsor'; value: ValueFact; text: string; held: string | null; /** Where the record comes from, with the field that is compared. */ on: Root; place: Place }
export interface ExitFact { condition: string; /** 200 to 399 when the source shows it. */ status: number | null; /** It hands the request on, as `return next()` does. */ passes: boolean; /** In a `catch`. */ caught: boolean; /** Calls the returned value came from. */ via: CallKey[]; /** The refusal at the same place, which another function may write. */ at: number; /** Only one of several answers. */ mixed: boolean; place: Place }
export interface SqlFactOf extends SqlClause { place: Place; /** Start of the text where the statement is made. */ at: number; /** What each value of `binds` is for, in the same order. Null when that is not plain. */ slots: (SqlSlot & { value: ValueFact })[] | null; /** Values that go into a part made at run time, so their column is not known. */ unplaced: number; /** What `prepare` is called on. Null when no `prepare` was found. */ on: Root | null; /** Values given to the statement, in order; empty when they are not written beside it. */ binds: ValueFact[]; /** Calls whose text is put into the statement, as in `WHERE uid = ? AND ${scope.sql}`. */ holes: CallKey[]; /** Columns that tie a row to somebody, from the text those calls give. Filled in by the loader. */ scoped: string[] }
export interface FunctionFacts {
  place: Place;
  /** Names of the parameters, null where one is taken apart. */
  params: (string | null)[];
  /** The last one takes every further argument. */
  rest: boolean;
  ties: TieFact[];
  /** `role(user) === 'admin'`: a role only when the called function gives one. */
  roleCalls: { key: CallKey; literals: string[]; place: Place }[];
  /** It gives the role of its first parameter. */
  givesRole: boolean;
  /** The source text, for a digest. */
  text: string;
  /** Its errors arrive as a rejected promise. */
  async: boolean;
  /** Names used here that the top of the file binds to a value which is not a function. */
  constants: string[];
  /** Loops and callbacks: code that can run more than once. */
  loops: Place[];
  refusals: RefusalFact[];
  /** Plain words that it returns to say what happened, as `return 'forbidden'` or `return { code: 'not_found' }` do, with the test that leads there. */
  words: (RefusalFact & { word: string })[];
  /** Columns that pieces of SQL text in this function compare with a value, and calls that give more of that text. */
  compared: string[];
  joins: CallKey[];
  calls: CallFact[];
  sql: SqlFactOf[];
  /** Hosts this function sends a request to; null for a computed address. */
  external: { host: string | null; place: Place }[];
  /** `.role` tests: the literals compared with. */
  roles: { literals: string[]; place: Place }[];
  /** Who is asking, tested against a record or a setting. `held` names the constant that keeps the result. */
  marks: { name: 'person' | 'project' | 'sponsor' | 'support-session' | 'feature-flag'; text: string; held: string | null; /** For a record that is compared with who asks. */ on: Root | null; /** What it is compared with. */ by: Root | null; place: Place }[];
  /** Where the values it returns come from. Refusals, null and plain words are left out. */
  returns: Root[];
  /** Answers whose status is not a number in the source. */
  computed: Place[];
  /** Calls that decide what this function returns: in a returned value, or in the test before it. */
  gates: CallKey[];
  /** Calls whose result goes into a returned value, also when another call only rewrites it. */
  feeds: CallKey[];
  /** Calls through a value whose function is not known. */
  dynamic: number;
  /** Returns inside a test that write no refusal themselves, so what comes after them does not run. */
  exits: ExitFact[];
  /** Branches that end with a return or a throw. What they do does not come before the code after them. */
  leaves: Place[];
  /** Those of them that always end with a throw, so the callers end too unless one of them catches it. */
  throwing: Place[];
}

const SHORT = 200;
const squeeze = (text: string): string => { const one = text.replace(/\s+/g, ' ').trim(); return one.length > SHORT ? `${one.slice(0, SHORT - 1)}…` : one; };
const isFunction = (node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(node) || ts.isFunctionExpression(node);
const CODE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/** Roles of chat messages. They say nothing about a person. */
const CHAT = new Set(['system', 'assistant', 'user', 'tool', 'developer']);
const ASKER = /(?:^|\.)(?:user|me|viewer|actor|caller|member)[!?]*\.(?:id|uid|user_id|email|founder_id|partner_id|advisor_id|investor_id)$|^(?:userId|viewerId|actorId|callerId|meId)$/;
/** Whose role counts: the person who asks, or their membership. The role of an agent or a message is not a permission. */
const PERSON_OBJECT = /(?:^|[.'"_]|\b)(?:user|me|viewer|actor|caller|member|membership|requester|principal)(?:['"]\))?[?!]*$/i;
/** `waived_by` and `saved_by` say who did something, which is no right to the record. */
const HOLDER = /(?:^|_)(?:id|uid|email)$|(?:^|_)(?:created|owned|uploaded|submitted|requested)_by$|(?:user|owner|founder|reviewer|sender|member|author|creator|partner|advisor)(?:Id|Uid)$|^createdBy$/;
/** A record that is the venture itself, so that its holder is the venture's own person. */
const VENTURE = /(?:^|\.)(?:project|venture)[!?]*\.\w+$/i;

interface Origin { keys: Set<CallKey>; inputs: Set<CallKey> }
const merge = (into: Origin, from: Origin): void => { for (const key of from.keys) into.keys.add(key); for (const key of from.inputs) into.inputs.add(key); };

export class SourceFile {
  private readonly source: ts.SourceFile;
  private readonly bytes: Uint32Array;
  constructor(text: string, language: string) {
    const extension = language === 'tsx' ? '.tsx' : language === 'jsx' ? '.jsx' : language === 'javascript' ? '.js' : '.ts';
    this.source = ts.createSourceFile(`/file${extension}`, text, ts.ScriptTarget.Latest, true);
    this.bytes = new Uint32Array(text.length + 1);
    for (let i = 0, at = 0; i < text.length; i += 1) { const code = text.charCodeAt(i); at += code < 0x80 ? 1 : code < 0x800 || (code >= 0xd800 && code <= 0xdfff) ? 2 : 3; this.bytes[i + 1] = at; }
  }
  private place(node: ts.Node): Place {
    const start = node.getStart(this.source);
    return { startLine: this.source.getLineAndCharacterOfPosition(start).line + 1, endLine: this.source.getLineAndCharacterOfPosition(node.getEnd()).line + 1, startByte: this.bytes[start]!, endByte: this.bytes[node.getEnd()]! };
  }
  private key(node: ts.Node): CallKey { return `${this.bytes[node.getStart(this.source)]!}-${this.bytes[node.getEnd()]!}`; }

  /** The last place looked for is a call that only names its functions. */
  private registration = false;
  /** The function a graph symbol names. A route names the call that registers it, so its functions are the arguments. */
  private find(startByte: number, endByte: number): ts.Node[] {
    const out: ts.Node[] = [];
    const visit = (node: ts.Node): void => {
      const start = this.bytes[node.getStart(this.source)]!;
      const end = this.bytes[node.getEnd()]!;
      if (end < startByte || start > endByte || out.length) return;
      if (end === endByte) {
        if (start === startByte) { out.push(node); return; }
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && this.bytes[node.expression.name.getStart(this.source)] === startByte) {
          const given = (list: readonly ts.Expression[]): ts.Node[] => list.map(strip).flatMap((argument) => (isFunction(argument) ? [argument] : ts.isCallExpression(argument) ? given(argument.arguments) : []));
          out.push(...given(node.arguments));
          if (!out.length) this.registration = true;
          return;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(this.source);
    return out;
  }

  /** Null when no declaration has exactly this place, which means the graph and the source disagree. */
  facts(startByte: number, endByte: number): FunctionFacts | null {
    this.registration = false;
    const roots = this.find(startByte, endByte);
    if (!roots.length && !this.registration) return null;
    const out: FunctionFacts = { returns: [], words: [], compared: [], joins: [], rest: false, params: [], ties: [], roleCalls: [], givesRole: false, place: roots[0] ? this.place(roots[0]) : { startLine: 0, endLine: 0, startByte, endByte }, text: roots.map((root) => root.getText(this.source)).join('\n'), async: roots.some((root) => ts.canHaveModifiers(functionOf(root)) && (ts.getModifiers(functionOf(root) as ts.HasModifiers) ?? []).some((item) => item.kind === ts.SyntaxKind.AsyncKeyword)), constants: this.used(roots), loops: [], refusals: [], calls: [], sql: [], external: [], roles: [], marks: [], computed: [], gates: [], feeds: [], dynamic: 0, exits: [], leaves: [], throwing: [] };
    for (const root of roots) this.read(root, out);
    return out;
  }

  private tops: Map<string, ts.VariableDeclaration> | null = null;
  /** Values at the top of the file, by name. Functions are symbols of their own. */
  private values(): Map<string, ts.VariableDeclaration> {
    this.tops ??= new Map(this.source.statements.filter(ts.isVariableStatement).flatMap((statement) => statement.declarationList.declarations).flatMap((item) => (ts.isIdentifier(item.name) && item.initializer && !isFunction(strip(item.initializer)) ? [[item.name.text, item] as const] : [])));
    return this.tops;
  }
  /** The text of such a value, with the text of the values it is made of. Null when the file has none of that name. */
  valueText(name: string): string | null {
    const seen = new Set<string>();
    const add = (one: string): void => { const item = this.values().get(one); if (!item || seen.has(one)) return; seen.add(one); for (const inner of this.used([item])) add(inner); };
    add(name);
    return seen.size ? [...seen].sort().map((one) => this.values().get(one)!.getText(this.source)).join('\n') : null;
  }
  private used(roots: ts.Node[]): string[] {
    const out = new Set<string>();
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && this.values().has(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node) && !roots.includes(node.parent)) out.add(node.text);
      ts.forEachChild(node, visit);
    };
    for (const root of roots) visit(root);
    return [...out].sort();
  }

  private kept: Map<string, ts.Expression> | null = null;
  /** Text constants at the top of the file. */
  private constants(): Map<string, ts.Expression> {
    this.kept ??= new Map(this.source.statements.filter(ts.isVariableStatement).flatMap((statement) => statement.declarationList.declarations).flatMap((item) => (ts.isIdentifier(item.name) && item.initializer && (ts.isStringLiteralLike(strip(item.initializer)) || ts.isTemplateExpression(strip(item.initializer)) || joined(strip(item.initializer))) ? [[item.name.text, strip(item.initializer)] as const] : [])));
    return this.kept;
  }
  /** The statuses an error table gives to thrown messages: `{ Unauthorized: 401, [STEP_UP]: 403 }`. */
  statuses(startByte: number, endByte: number): Map<string, { status: number; place: Place }> {
    const out = new Map<string, { status: number; place: Place }>();
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node)) {
        const status = numeric(node.initializer);
        const name = ts.isComputedPropertyName(node.name) ? (ts.isIdentifier(node.name.expression) ? `#${node.name.expression.text}` : null) : ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : null;
        if (name && status !== null && status >= 400 && status <= 599) out.set(name, { status, place: this.place(node) });
      }
      ts.forEachChild(node, visit);
    };
    for (const node of this.find(startByte, endByte)) visit(node);
    return out;
  }

  private read(root: ts.Node, out: FunctionFacts): void {
    const source = this.source;
    /** Names bound in this function, and the calls their value came from. */
    const origins = new Map<string, Origin>();
    /** A named inner function is a symbol of its own, so its body is not read as part of this one. */
    const separate = (node: ts.Node): boolean => node !== root && (ts.isFunctionDeclaration(node) || ts.isClassLike(node)
      || (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && isFunction(strip(node.initializer))));

    const callsIn = (node: ts.Node): Origin => {
      const found: Origin = { keys: new Set(), inputs: new Set() };
      const visit = (inner: ts.Node): void => {
        if (ts.isCallExpression(inner) || ts.isNewExpression(inner)) {
          // The outer call decides. What its arguments came from only feeds it.
          found.keys.add(this.key(inner));
          visit(inner.expression);
          // `ids.some((id) => !readable.has(id))` asks what its function asks.
          if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression) && /^(?:some|every)$/.test(inner.expression.name.text)) for (const argument of inner.arguments) if (ts.isArrowFunction(argument) && !ts.isBlock(argument.body)) merge(found, callsIn(argument.body));
          for (const argument of inner.arguments ?? []) if (!isFunction(argument)) { const fed = callsIn(argument); for (const key of [...fed.keys, ...fed.inputs]) found.inputs.add(key); }
          return;
        }
        if (ts.isIdentifier(inner) && !(ts.isPropertyAccessExpression(inner.parent) && inner.parent.name === inner) && !(ts.isPropertyAssignment(inner.parent) && inner.parent.name === inner)) { const origin = origins.get(inner.text); if (origin) merge(found, origin); }
        ts.forEachChild(inner, visit);
      };
      visit(node);
      return found;
    };
    const bind = (name: ts.BindingName, keys: Origin): void => {
      if (ts.isIdentifier(name)) { const known = origins.get(name.text) ?? { keys: new Set(), inputs: new Set() }; merge(known, keys); origins.set(name.text, known); return; }
      for (const element of name.elements) if (ts.isBindingElement(element)) bind(element.name, keys);
    };
    /** Where the names of this function got their values. */
    const values = new Map<string, ts.Expression[]>();
    /** Every value a name is given, with the fields read from it. Null for one that this function does not show. */
    const sources = new Map<string, { value: { node: ts.Expression } | { index: number } | null; path: string[] }[]>();
    const nameValue = (name: ts.BindingName, value: { node: ts.Expression } | { index: number } | null, path: string[]): void => {
      if (ts.isIdentifier(name)) { sources.set(name.text, [...(sources.get(name.text) ?? []), { value, path }]); return; }
      name.elements.forEach((element, i) => { if (ts.isBindingElement(element)) nameValue(element.name, element.dotDotDotToken ? null : value, [...path, ts.isArrayBindingPattern(name) ? String(i) : element.propertyName && !ts.isComputedPropertyName(element.propertyName) ? element.propertyName.text : ts.isIdentifier(element.name) ? element.name.text : '?']); });
    };
    const collect = (node: ts.Node): void => {
      if (separate(node)) return;
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) values.set(node.name.text, [...(values.get(node.name.text) ?? []), node.initializer]);
      if (ts.isVariableDeclaration(node) && node.initializer) { bind(node.name, callsIn(node.initializer)); nameValue(node.name, { node: node.initializer }, []); }
      else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) { bind(node.left, callsIn(node.right)); nameValue(node.left, { node: node.right }, []); }
      else if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) for (const item of node.initializer.declarations) nameValue(item.name, { node: node.expression }, ['[]']);
      else if (isFunction(node) && node !== functionOf(root)) {
        // `rows.map((row) => …)`: the first parameter is one of the rows. Any other callback gets a value from somewhere else.
        const call = node.parent;
        const list = ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && /^(?:map|forEach|filter|flatMap|some|every|find)$/.test(call.expression.name.text) ? call.expression.expression : null;
        node.parameters.forEach((item, i) => nameValue(item.name, list && i === 0 ? { node: list } : null, ['[]']));
      }
      ts.forEachChild(node, collect);
    };
    collect(root);

    /** This function, and a function it returns, as in `const write = (run) => async (c) => {…}`: calling the one leads to the other. */
    const own = new Set<ts.Node>([root]);
    let last = functionOf(root);
    for (let depth = 0; depth < 3 && ts.isFunctionLike(last); depth += 1) {
      own.add(last);
      const body: ts.Node | undefined = 'body' in last ? last.body as ts.Node | undefined : undefined;
      if (!body) break;
      let next: ts.Node | undefined = ts.isBlock(body) ? undefined : strip(body as ts.Expression);
      if (ts.isBlock(body)) { const end = body.statements.at(-1); if (end && ts.isReturnStatement(end) && end.expression) next = strip(end.expression); }
      if (!next || !isFunction(next)) break;
      last = next;
    }
    const outer = functionOf(root);
    const given = new Set(own.size > 2 || (own.size === 2 && outer === root) ? ('parameters' in outer ? (outer as ts.FunctionLikeDeclaration).parameters : []).flatMap((item) => (ts.isIdentifier(item.name) ? [item.name.text] : [])) : []);

    const names = ('parameters' in outer ? [...(outer as ts.FunctionLikeDeclaration).parameters] : []).map((item) => (ts.isIdentifier(item.name) ? item.name.text : null));
    out.params = names;
    if ('parameters' in outer) (outer as ts.FunctionLikeDeclaration).parameters.forEach((item, index) => nameValue(item.name, item.dotDotDotToken ? null : { index }, []));
    for (const one of own) if (one !== outer && ts.isFunctionLike(one)) one.parameters.forEach((item) => nameValue(item.name, null, []));
    // A long function gives one name many values, which rest on each other. Each expression is worked out once.
    const settled = new Map<ts.Node, Root>();
    const open = new Set<ts.Node>();
    const rootOf = (node: ts.Expression, depth = 12): Root => {
      const value = same(node);
      const known = settled.get(value);
      if (known) return known;
      if (open.has(value)) return { from: 'unknown', why: 'a value that is made from itself' };
      open.add(value);
      const found = workOut(value, depth);
      open.delete(value);
      const root: Root = (found.from === 'either' && found.of.length > 12) || ((found.from === 'object' || found.from === 'either') && JSON.stringify(found).length > 8_000) ? { from: 'unknown', why: 'a value with too many ways to follow' } : found;
      settled.set(value, root);
      return root;
    };
    const workOut = (value: ts.Expression, depth: number): Root => {
      if (depth < 0) return { from: 'unknown', why: 'the value is passed on too often to follow' };
      if (ts.isStringLiteralLike(value) || ts.isNumericLiteral(value) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(value.kind) || (ts.isIdentifier(value) && value.text === 'undefined') || ts.isPrefixUnaryExpression(value)) return { from: 'literal' };
      if (ts.isIdentifier(value)) {
        const known = sources.get(value.text);
        // Only a name that nothing here gives a value is taken at its word. `const userId = c.req.param('user')` is what the caller sent.
        if (!known && ASKER.test(value.text)) return { from: 'asker' };
        if (!known) return this.values().has(value.text) || this.constants().has(value.text) ? { from: 'literal' } : { from: 'unknown', why: `the name ${value.text} is not given a value here` };
        return either(known.map((one) => (one.value === null ? { from: 'unknown' as const, why: `${value.text} is given by a caller that is not followed` } : readPath('index' in one.value ? { from: 'param', index: one.value.index, path: [] } : rootOf(one.value.node, depth - 1), one.path))));
      }
      if (ts.isPropertyAccessExpression(value)) {
        const base = strip(value.expression);
        const holder = ts.isPropertyAccessExpression(base) ? base.name.text : ts.isIdentifier(base) ? base.text : '';
        if (holder === 'env' && /^[A-Z]/.test(value.name.text)) return { from: 'config', name: value.name.text };
        const person = rootOf(value.expression, depth - 1);
        if (ASKER.test(value.getText(source)) && !(person.from === 'either' ? person.of : [person]).some((one) => one.from === 'sql' || one.from === 'request')) return { from: 'asker' };
        return readPath(person, [value.name.text]);
      }
      if (ts.isElementAccessExpression(value)) { const at = strip(value.argumentExpression); return readPath(rootOf(value.expression, depth - 1), [ts.isStringLiteralLike(at) || ts.isNumericLiteral(at) ? at.text : '[]']); }
      if (ts.isBinaryExpression(value) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(value.operatorToken.kind)) return either([rootOf(value.left, depth - 1), rootOf(value.right, depth - 1)]);
      if (ts.isConditionalExpression(value)) return either([rootOf(value.whenTrue, depth - 1), rootOf(value.whenFalse, depth - 1)]);
      if (ts.isObjectLiteralExpression(value)) {
        if (value.properties.some((item) => !ts.isPropertyAssignment(item) && !ts.isShorthandPropertyAssignment(item))) return { from: 'unknown', why: 'an object that is put together from others' };
        return { from: 'object', fields: Object.fromEntries(value.properties.map((item) => (ts.isPropertyAssignment(item) ? [item.name.getText(source).replace(/^['"]|['"]$/g, ''), rootOf(item.initializer, depth - 1)] : [(item as ts.ShorthandPropertyAssignment).name.text, rootOf((item as ts.ShorthandPropertyAssignment).name, depth - 1)]))) };
      }
      if (ts.isNewExpression(value)) return value.expression.getText(source) === 'Date' ? { from: 'time' } : { from: 'unknown', why: 'an object that is made here' };
      if (ts.isCallExpression(value)) {
        const callee = strip(value.expression);
        const text = callee.getText(source);
        const word = value.arguments[0] && ts.isStringLiteralLike(strip(value.arguments[0])) ? (strip(value.arguments[0]) as ts.StringLiteralLike).text : null;
        const asked = /(?:^|\.)req\.(param|query|header|json|valid|parseBody|formData|text)$/.exec(text)?.[1];
        if (asked) return { from: 'request', name: ['param', 'query', 'header'].includes(asked) ? `${asked}:${word ?? '?'}` : 'body' };
        if (/^(?:c|ctx|context)\.get$/.test(text) && word) return { from: 'context', name: word, path: [] };
        if (/^(?:globalThis\.)?crypto\.randomUUID$|^(?:nanoid|uuid|uuidv4|ulid)$/.test(text)) return { from: 'made' };
        if (/^(?:Date\.now|Math\.random)$/.test(text)) return { from: 'time' };
        if (ts.isPropertyAccessExpression(callee)) {
          const found = prepared(callee.expression);
          const row = (path: string[]): Root => either(found!.map((at) => ({ from: 'sql', at, path })));
          if (found !== null && callee.name.text === 'first') return row(word === null ? [] : [word]);
          if (found !== null && callee.name.text === 'all') return row(['()']);
          // What a write answers says which row it made or changed.
          if (found !== null && callee.name.text === 'run') return row(['run()']);
          if (/^(?:toISOString|getTime)$/.test(callee.name.text) && rootOf(callee.expression, depth - 1).from === 'time') return { from: 'time' };
        }
        return { from: 'call', key: this.key(value), path: [] };
      }
      // `await sql`SELECT …``: the rows of a tagged template.
      if (ts.isTaggedTemplateExpression(value) && sqlClauses(textOf(value.template, this.constants())).length) return { from: 'sql', at: this.bytes[value.template.getStart(source)]!, path: ['()'] };
      return { from: 'unknown', why: 'a value that is worked out here' };
    };
    /** `env.DB.prepare(TEXT).bind(…)`: where the text stands. */
    const prepared = (node: ts.Expression): number[] | null => {
      let at = strip(node);
      for (let i = 0; i < 6; i += 1) {
        if (ts.isIdentifier(at)) { const known = sources.get(at.text); const only = known?.length === 1 && known[0]!.path.length === 0 ? known[0]!.value : null; if (!only || !('node' in only)) return null; at = strip(only.node); continue; }
        if (!ts.isCallExpression(at) || !ts.isPropertyAccessExpression(at.expression)) return null;
        if (at.expression.name.text === 'prepare') return at.arguments[0] ? texts(at.arguments[0]).map((text) => this.bytes[text.getStart(source)]!) : null;
        if (at.expression.name.text !== 'bind') return null;
        at = strip(at.expression.expression);
      }
      return null;
    };
    /** The text a statement is made from. `const text = own ? A : B` can be either. */
    const texts = (node: ts.Expression): ts.Expression[] => {
      const value = strip(node);
      if (ts.isConditionalExpression(value)) return [...texts(value.whenTrue), ...texts(value.whenFalse)];
      const known = ts.isIdentifier(value) ? sources.get(value.text) : undefined;
      return known?.length === 1 && known[0]!.path.length === 0 && known[0]!.value && 'node' in known[0]!.value ? texts(known[0]!.value.node) : [value];
    };
    out.rest = 'parameters' in outer && (outer as ts.FunctionLikeDeclaration).parameters.at(-1)?.dotDotDotToken !== undefined;
    /** The value is named like the person who asks, and nothing here shows that it is something else. */
    const asks = (node: ts.Expression): boolean => { if (!ASKER.test(node.getText(source))) return false; const root = rootOf(node); return !(root.from === 'either' ? root.of : [root]).some((one) => one.from === 'sql' || one.from === 'request' || one.from === 'literal' || one.from === 'config'); };
    const valueOf = (node: ts.Expression): ValueFact => {
      const value = plain(node);
      let base: ts.Expression = value;
      while (ts.isPropertyAccessExpression(base)) base = strip(base.expression);
      const from = ts.isIdentifier(base) ? [...(origins.get(base.text)?.keys ?? [])] : ts.isCallExpression(base) ? [this.key(base)] : [];
      const param = ts.isIdentifier(value) && names.includes(value.text) && !from.length ? value.text : null;
      return { asker: asks(value), param, call: from.length === 1 ? from[0]! : null, name: ts.isIdentifier(value) ? this.bytes[value.getStart(source)]! : null, root: ts.isSpreadElement(node) ? { from: 'unknown', why: 'a list of values' } : rootOf(node) };
    };
    /** `...common` as its own values, when `common` is one list that is written out. */
    const spread = (list: readonly ts.Expression[], depth = 3): ts.Expression[] => list.flatMap((item) => {
      if (!ts.isSpreadElement(item) || depth === 0) return [item];
      const value = strip(item.expression);
      const known = ts.isIdentifier(value) ? sources.get(value.text) : undefined;
      const one = known?.length === 1 && known[0]!.path.length === 0 && known[0]!.value && 'node' in known[0]!.value ? strip(known[0]!.value.node) : value;
      // A list that something is added to later is not the one that is written here.
      const grows = ts.isIdentifier(value) && ['push', 'unshift', 'splice'].flatMap(later).some((call) => (call.expression as ts.PropertyAccessExpression).expression.getText(source) === value.text);
      return ts.isArrayLiteralExpression(one) && !grows ? spread(one.elements, depth - 1) : [item];
    });
    /** What `.bind(…)` or the holes of a tagged template give to the statement at `node`. */
    const bindsOf = (node: ts.Node): ValueFact[] => {
      const parent = node.parent;
      if (ts.isTaggedTemplateExpression(parent) && parent.template === node && ts.isTemplateExpression(node)) return node.templateSpans.map((span) => valueOf(span.expression));
      if (!ts.isCallExpression(parent)) {
        // `const text = own ? 'A' : 'B'; DB.prepare(text).bind(…)`, when only one statement is made from it.
        let up: ts.Node = node;
        while (ts.isParenthesizedExpression(up.parent) || (ts.isConditionalExpression(up.parent) && up.parent.condition !== up)) up = up.parent;
        const name = ts.isVariableDeclaration(up.parent) && ts.isIdentifier(up.parent.name) ? up.parent.name.text : null;
        const uses = name === null || (sources.get(name)?.length ?? 0) !== 1 ? [] : later('prepare').filter((call) => { const text = call.arguments[0] && strip(call.arguments[0]); return text && ts.isIdentifier(text) && text.text === name; });
        return uses.length === 1 ? bindsOf(uses[0]!.arguments[0]!) : [];
      }
      const method = ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) && parent.expression.name.text === 'prepare' ? parent.parent : null;
      if (method && ts.isPropertyAccessExpression(method) && method.name.text === 'bind' && ts.isCallExpression(method.parent)) return spread(method.parent.arguments).map(valueOf);
      // `const save = DB.prepare(…); await save.bind(…).run()`: one use only, or the values of one would stand for the other.
      const kept = method?.parent && ts.isVariableDeclaration(method.parent) && ts.isIdentifier(method.parent.name) ? method.parent.name.text : null;
      const uses = kept === null ? [] : later('bind').filter((call) => ts.isIdentifier(strip((call.expression as ts.PropertyAccessExpression).expression)) && (strip((call.expression as ts.PropertyAccessExpression).expression) as ts.Identifier).text === kept);
      return uses.length === 1 ? spread(uses[0]!.arguments).map(valueOf) : [];
    };
    const listed = new Map<string, ts.CallExpression[]>();
    /** Calls of a method with this name, anywhere in the function. */
    const later = (method: string): ts.CallExpression[] => {
      const known = listed.get(method);
      if (known) return known;
      const found: ts.CallExpression[] = [];
      const look = (node: ts.Node): void => { if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === method) found.push(node); ts.forEachChild(node, look); };
      look(root);
      listed.set(method, found);
      return found;
    };
    /** Joins each value to its column. A part made at run time can hold values too, so only the values outside of it are joined by place. */
    const slotsOf = (text: string, binds: ValueFact[], template: boolean): SqlFactOf['slots'] => {
      const read = sqlSlots(text, template);
      if (!read) return null;
      const { slots, around } = read;
      if (!around) return slots.length === binds.length && !binds.some((value) => value.root.from === 'unknown' && value.root.why === 'a list of values') ? slots.map((slot, i) => ({ ...slot, value: binds[i]! })) : null;
      if (binds.length < around.before + around.after || binds.some((value) => value.root.from === 'unknown' && value.root.why === 'a list of values')) return null;
      return [...slots.slice(0, around.before).map((slot, i) => ({ ...slot, value: binds[i]! })), ...slots.slice(slots.length - around.after).map((slot, i) => ({ ...slot, value: binds[binds.length - around.after + i]! }))];
    };
    /** The database that a text is prepared on, when it is the argument of `prepare` or a constant that one `prepare` takes. */
    const receiverOf = (node: ts.Node): Root | null => {
      let up: ts.Node = node;
      while (ts.isParenthesizedExpression(up.parent) || ts.isConditionalExpression(up.parent)) up = up.parent;
      let call: ts.Node | undefined = up.parent;
      if (ts.isVariableDeclaration(call) && ts.isIdentifier(call.name)) { const name = call.name.text; const uses = later('prepare').filter((one) => { const text = one.arguments[0] && strip(one.arguments[0]); return text && ts.isIdentifier(text) && text.text === name; }); call = uses.length === 1 ? uses[0] : undefined; }
      return call && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'prepare' ? rootOf(call.expression.expression) : null;
    };
    const statement = (text: string, at: ts.Node, stands: ts.Node, holes: CallKey[]): void => {
      const clauses = sqlClauses(text);
      if (!clauses.length) return;
      const binds = bindsOf(at);
      const slots = slotsOf(text, binds, ts.isTaggedTemplateExpression(at.parent));
      for (const clause of clauses) out.sql.push({ ...clause, place: this.place(stands), at: this.bytes[at.getStart(source)]!, binds, slots, unplaced: slots ? binds.length - slots.length : 0, on: receiverOf(at), holes, scoped: [] });
    };

    const holesOf = (node: ts.Node): CallKey[] => {
      if (ts.isTemplateExpression(node)) return [...new Set(node.templateSpans.flatMap((span) => [...callsIn(span.expression).keys]))].sort();
      if (ts.isBinaryExpression(node)) return [...new Set([...holesOf(node.left), ...holesOf(node.right)])].sort();
      return ts.isStringLiteralLike(node) ? [] : [...callsIn(node).keys].sort();
    };

    /** `a && b` as its parts. */
    const together = (node: ts.Expression): ts.Expression[] => { const test = strip(node); return ts.isBinaryExpression(test) && test.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? [...together(test.left), ...together(test.right)] : [test]; };
    /** The test reads the query, a header or the body, and nothing else. A part of the address is always there. */
    const ofCaller = (node: ts.Expression): boolean => {
      const test = strip(node);
      if (ts.isPrefixUnaryExpression(test)) return ofCaller(test.operand);
      const sides = ts.isBinaryExpression(test) && test.operatorToken.kind >= ts.SyntaxKind.LessThanToken && test.operatorToken.kind <= ts.SyntaxKind.ExclamationEqualsEqualsToken ? [test.left, test.right] : [test];
      const roots = sides.map((side) => rootOf(ts.isTypeOfExpression(strip(side)) ? (strip(side) as ts.TypeOfExpression).expression : side));
      return roots.some((root) => root.from === 'request' && !root.name.startsWith('param:')) && roots.every((root) => root.from === 'request' || root.from === 'literal');
    };
    /** The nearest tests that lead to `node`, innermost last. */
    const leading = (node: ts.Node): { text: string; full: string; names: string[]; keys: Origin; direct: Set<CallKey>; avoidable: boolean } | null => {
      const parts: string[] = [];
      const all: ts.Expression[] = [];
      const names: string[] = [];
      const named = (inner: ts.Node): void => { if (ts.isIdentifier(inner) && !(ts.isPropertyAccessExpression(inner.parent) && inner.parent.name === inner)) names.push(inner.text); ts.forEachChild(inner, named); };
      const direct = new Set<CallKey>();
      const written = (inner: ts.Node): void => { if (ts.isCallExpression(inner)) { direct.add(this.key(inner)); return; } ts.forEachChild(inner, written); };
      const keys: Origin = { keys: new Set(), inputs: new Set() };
      let current = node;
      while (current !== root && current.parent) {
        const parent: ts.Node = current.parent;
        if (isFunction(parent) && !own.has(parent)) break;
        const add = (test: ts.Expression, negated: boolean): void => { parts.unshift(negated ? `not (${test.getText(source)})` : test.getText(source)); merge(keys, callsIn(test)); written(test); named(test); if (!negated) all.push(...together(test)); };
        if (ts.isIfStatement(parent) && current !== parent.expression) add(parent.expression, current === parent.elseStatement);
        else if (ts.isConditionalExpression(parent) && current !== parent.condition) add(parent.condition, current === parent.whenFalse);
        else if (ts.isBinaryExpression(parent) && current === parent.right && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind)) add(parent.left, parent.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken);
        else if (ts.isCatchClause(parent)) { parts.unshift('an error was thrown'); }
        else if (ts.isCaseClause(parent) && current !== parent.expression) add(parent.expression, false);
        current = parent;
      }
      return parts.length ? { text: squeeze(parts.join(' && ')), full: parts.join(' && '), names, keys, direct, avoidable: all.some(ofCaller) && !all.every(ofCaller) } : null;
    };
    /** Whether each way through a block gives an answer or throws. */
    const ends = (statement: ts.Statement | undefined): boolean => statement !== undefined && (ts.isReturnStatement(statement) || ts.isThrowStatement(statement) || (ts.isBlock(statement) && ends(statement.statements.at(-1))) || (ts.isIfStatement(statement) && ends(statement.thenStatement) && ends(statement.elseStatement)));
    const wrapped = (node: ts.Node): { conditional: boolean; caught: boolean; resumes: boolean; catchers: CallKey[]; returned: boolean; floating: boolean } => {
      const catchers: CallKey[] = [];
      let conditional = false;
      let floating = false;
      let waited = false;
      let caught = false;
      let resumes = false;
      let returned = false;
      let current = node;
      while (current !== root && current.parent) {
        const parent: ts.Node = current.parent;
        if (ts.isAwaitExpression(parent)) waited = true;
        if (!waited && (ts.isExpressionStatement(parent) || ts.isVoidExpression(parent) || (ts.isCallExpression(parent) && current !== parent.expression && /(?:^|\.)waitUntil$/.test(parent.expression.getText(source))))) floating = true;
        if (ts.isStatement(parent) || (isFunction(parent) && !own.has(parent))) waited = true;
        if ((ts.isIfStatement(parent) && current !== parent.expression) || (ts.isConditionalExpression(parent) && current !== parent.condition) || ts.isCatchClause(parent) || ts.isIterationStatement(parent, false) || (isFunction(parent) && !own.has(parent))
          || (ts.isBinaryExpression(parent) && current === parent.right && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind))) conditional = true;
        if (ts.isTryStatement(parent) && current === parent.tryBlock && parent.catchClause) { const by = passedOn(parent.catchClause); if (by) catchers.push(this.key(by)); else { caught = true; if (!ends(parent.catchClause.block)) resumes = true; } }
        if (ts.isPropertyAccessExpression(parent) && parent.name.text === 'catch' && ts.isCallExpression(parent.parent)) { caught = true; resumes = true; }
        if (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && own.has(parent) && current === parent.body)) returned = true;
        current = parent;
      }
      return { conditional, caught, resumes, catchers, returned, floating };
    };
    /** `catch (e) { return mapError(c, e); }`: one function answers for the error. */
    const passedOn = (clause: ts.CatchClause): ts.CallExpression | null => {
      const end = clause.block.statements.at(-1);
      const name = clause.variableDeclaration && ts.isIdentifier(clause.variableDeclaration.name) ? clause.variableDeclaration.name.text : null;
      if (!name || !end || !ts.isReturnStatement(end) || !end.expression || clause.block.statements.slice(0, -1).some((item) => !ts.isExpressionStatement(item))) return null;
      const call = strip(end.expression);
      return ts.isCallExpression(call) && call.arguments.some((item) => { const value = strip(item); return ts.isIdentifier(value) && value.text === name; }) ? call : null;
    };

    /** A status and code written in this expression, or null when it is not a refusal. */
    const refusalIn = (node: ts.Node, depth = 0): { status: number | null; code: string | null } | null => {
      const value = ts.isExpression(node) ? strip(node) : node;
      if (depth > 3) return null;
      if (ts.isCallExpression(value) || ts.isNewExpression(value)) {
        const args = value.arguments ?? ts.factory.createNodeArray<ts.Expression>();
        const status = args.map((argument) => numeric(argument) ?? (ts.isObjectLiteralExpression(argument) ? property(argument, 'status') : null)).find((found) => found !== null && found >= 400 && found <= 599) ?? null;
        if (status === null) return null;
        // A word after the sentence, as in `new Refused(409, 'It was sent.', 'title')`, names a field. The code comes before the sentence, or in an object.
        const said = args.findIndex((argument) => ts.isTemplateExpression(argument) || (ts.isStringLiteralLike(argument) && /\s/.test(argument.text)));
        const written = args.map((argument) => (ts.isObjectLiteralExpression(argument) ? named(argument) : null)).find((found) => found !== null);
        const word = args.slice(0, said < 0 ? undefined : said).find((argument): argument is ts.StringLiteralLike => ts.isStringLiteralLike(argument) && CODE.test(argument.text));
        return { status, code: written ?? word?.text ?? null };
      }
      if (ts.isObjectLiteralExpression(value)) {
        const status = property(value, 'status');
        if (status !== null && status >= 400 && status <= 599) return { status, code: named(value) ?? named(value.properties.find((item): item is ts.PropertyAssignment & { initializer: ts.ObjectLiteralExpression } => ts.isPropertyAssignment(item) && item.name.getText(source) === 'body' && ts.isObjectLiteralExpression(item.initializer))?.initializer) };
        if (value.properties.some((item) => ts.isPropertyAssignment(item) && item.name.getText(source) === 'ok' && item.initializer.kind === ts.SyntaxKind.FalseKeyword)) return { status: null, code: named(value) };
        for (const item of value.properties) if (ts.isPropertyAssignment(item)) { const inner = refusalIn(item.initializer, depth + 1); if (inner) return inner; }
      }
      return null;
    };
    const property = (object: ts.ObjectLiteralExpression, name: string): number | null => { const item = object.properties.find((entry) => ts.isPropertyAssignment(entry) && entry.name.getText(source) === name); return item && ts.isPropertyAssignment(item) ? numeric(item.initializer) : null; };
    const named = (object: ts.ObjectLiteralExpression | undefined): string | null => {
      if (!object) return null;
      for (const name of ['code', 'error', 'detail', 'reason', 'refusal']) for (const item of object.properties) {
        if (ts.isPropertyAssignment(item) && item.name.getText(source) === name && ts.isStringLiteralLike(item.initializer) && CODE.test(item.initializer.text)) return item.initializer.text;
      }
      return null;
    };
    const wordsIn = (value: ts.Expression): string[] => {
      if (ts.isStringLiteralLike(value)) return CODE.test(value.text) ? [value.text] : [];
      return ts.isObjectLiteralExpression(value) ? value.properties.flatMap((item) => (ts.isPropertyAssignment(item) && ts.isStringLiteralLike(item.initializer) && CODE.test(item.initializer.text) ? [item.initializer.text] : [])) : [];
    };
    /** The name whose value is the code of this answer. */
    const variable = (node: ts.Node): string | null => {
      if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'code') return ts.isIdentifier(node.initializer) ? node.initializer.text : null;
      if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'code') return 'code';
      return ts.forEachChild(node, variable) ?? null;
    };
    /** Every value an expression can end as: both sides of `? :`, `??`, `||` and `&&`. */
    const outcomes = (node: ts.Expression): ts.Expression[] => {
      const value = strip(node);
      if (ts.isConditionalExpression(value)) return [...outcomes(value.whenTrue), ...outcomes(value.whenFalse)];
      if (ts.isBinaryExpression(value) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(value.operatorToken.kind)) return [...outcomes(value.left), ...outcomes(value.right)];
      return [value];
    };
    const refuse = (expression: ts.Expression, thrown: boolean): void => {
      for (const value of outcomes(expression)) {
        const written = refusalIn(value);
        const test = leading(value);
        const base = { condition: test?.text ?? null, avoidable: test?.avoidable ?? false, decidedBy: [...(test?.keys.keys ?? [])].sort(), direct: [...(test?.direct ?? [])].sort(), inputs: [...(test?.keys.inputs ?? [])].sort(), codes: {}, message: null, thrown, reads: test ? [...new Set(test.names)].flatMap((name) => values.get(name) ?? []).map((item) => this.place(item)) : [], made: thrown ? (ts.isNewExpression(value) ? value.expression.getText(source) : ts.isCallExpression(value) ? 'Response' : null) : null, ...(({ caught, resumes, catchers }) => ({ caught, resumes, catchers }))(wrapped(value)), returnedAt: thrown ? null : this.place(expression.parent).startByte, place: this.place(value) };
        if (!thrown && !written) for (const word of wordsIn(value)) out.words.push({ ...base, status: null, code: null, via: [], word });
        if (written) {
          // `code: why` after `why === 'x'` is the code x. Any other name stays unknown.
          const name = written.code === null ? variable(value) : null;
          const tests = name ? [...(test?.full ?? '').matchAll(new RegExp(`\\b${name}\\s*===\\s*'([^']+)'`, 'g'))].map((match) => match[1]!) : [];
          out.refusals.push({ ...base, ...written, code: written.code ?? (new Set(tests).size === 1 && !(test?.full ?? '').includes('||') && !(test?.full ?? '').includes('not (') ? tests[0]! : null), via: [] }); continue;
        }
        const message = thrown && ts.isNewExpression(value) && value.expression.getText(source) === 'Error' ? value.arguments?.[0] : undefined;
        if (message && (ts.isStringLiteralLike(message) || ts.isIdentifier(message))) out.refusals.push({ ...base, status: null, code: null, via: [], message: ts.isIdentifier(message) ? `#${message.text}` : message.text });
        // `return notFound(c)`, `return s.refused`, `return earlier`: another function chose the answer.
        else if (ts.isCallExpression(value) || ts.isNewExpression(value) || ts.isIdentifier(value) || ts.isPropertyAccessExpression(value) || ts.isObjectLiteralExpression(value)) {
          const via = [...(ts.isCallExpression(value) || ts.isNewExpression(value) ? [this.key(value)] : callsIn(value).keys)].sort();
          const code = ts.isCallExpression(value) || ts.isNewExpression(value) ? value.arguments?.find((argument) => ts.isStringLiteralLike(argument) && CODE.test(argument.text)) : undefined;
          if (via.length) out.refusals.push({ ...base, status: null, code: null, via, codes: code && ts.isStringLiteralLike(code) ? { [via[0]!]: code.text } : {} });
        }
      }
    };

    /** The return leaves this function, not a callback in it. */
    const mine = (node: ts.Node): boolean => { let current = node.parent; while (current && !ts.isFunctionLike(current)) current = current.parent; return own.has(current); };
    /** Nothing after this statement runs once it is entered. */
    const leaves = (node: ts.Statement | undefined): boolean => node !== undefined && (ts.isReturnStatement(node) || ts.isThrowStatement(node) || (ts.isBlock(node) && leaves(node.statements.at(-1))) || (ts.isIfStatement(node) && leaves(node.thenStatement) && leaves(node.elseStatement)));
    const visit = (node: ts.Node): void => {
      if (separate(node)) return;
      if (ts.isIfStatement(node)) for (const branch of [node.thenStatement, node.elseStatement]) if (leaves(branch)) out.leaves.push(this.place(branch!));
      // A `catch` that ends the request writes only for the request that it ends.
      if (ts.isCatchClause(node) && leaves(node.block)) out.leaves.push(this.place(node));
      if (ts.isCatchClause(node) && ts.isThrowStatement(node.block.statements.at(-1) ?? node)) out.throwing.push(this.place(node));
      if (ts.isIterationStatement(node, false) || (isFunction(node) && !own.has(node) && ts.isCallExpression(node.parent) && node.parent.arguments.includes(node as ts.Expression))) out.loops.push(this.place(node));
      if (ts.isReturnStatement(node) && node.expression) { const from = callsIn(node.expression); out.feeds.push(...from.keys, ...from.inputs); }
      if (ts.isReturnStatement(node)) { const test = leading(node)?.keys; for (const from of [test, node.expression ? callsIn(node.expression) : undefined]) if (from) out.gates.push(...from.keys); }
      if (ts.isReturnStatement(node)) {
        const written = out.refusals.length;
        if (node.expression) refuse(node.expression, false);
        const test = leading(node);
        const ends = node.expression ? outcomes(node.expression).length : 1;
        if (test && mine(node) && out.refusals.slice(written).filter((item) => item.status !== null).length < ends) {
          const call = node.expression ? strip(node.expression) : null;
          const name = call && ts.isCallExpression(call) ? (ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : call.expression.getText(source)) : null;
          const status = call && ts.isCallExpression(call) && name && /^(?:json|text|body|html|redirect)$/.test(name) ? call.arguments.slice(1).map(numeric).find((found) => found !== null) ?? (call.arguments.length > 1 ? null : name === 'redirect' ? 302 : 200) : null;
          out.exits.push({ condition: test.text, status, passes: name === 'next', caught: /^an error was thrown/.test(test.text), via: call ? [...callsIn(call).keys].sort() : [], at: this.place(node).startByte, mixed: ends > 1, place: this.place(node) });
        }
      }
      else if (ts.isThrowStatement(node)) refuse(node.expression, true);
      else if (node === root && ts.isArrowFunction(node) && !ts.isBlock(node.body)) { refuse(node.body, false); out.gates.push(...callsIn(node.body).keys); }
      else if (node === root && ts.isVariableDeclaration(node) && node.initializer) { const fn = strip(node.initializer); if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) { refuse(fn.body, false); out.gates.push(...callsIn(fn.body).keys); } }

      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const callee = node.expression;
        out.calls.push({ key: this.key(node), param: ts.isIdentifier(callee) && names.includes(callee.text) && !origins.has(callee.text) ? callee.text : null, args: [...(node.arguments ?? [])].map(valueOf), words: [...(node.arguments ?? [])].map((item) => (ts.isStringLiteralLike(item) ? item.text : null)), text: squeeze(callee.getText(source)).slice(0, 80), ...wrapped(node), handed: ts.isIdentifier(callee) && given.has(callee.text), place: this.place(node) });
        const first = node.arguments?.[0];
        if (ts.isIdentifier(callee) && callee.text === 'fetch' && first) {
          const text = ts.isStringLiteralLike(first) ? first.text : ts.isTemplateExpression(first) ? first.head.text : '';
          out.external.push({ host: /^https?:\/\/([^/?#$]+)(?:[/?#]|$)/.exec(text)?.[1] ?? null, place: this.place(node) });
        }
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^(?:role|roleOf|getRole|userRole)$/.test(node.expression.text)) { const literals = compared(node); if (literals.length) out.roleCalls.push({ key: this.key(node), literals, place: this.place(node) }); }
      if (ts.isPropertyAccessExpression(node)) {
        const name = node.name.text;
        if (name === 'role' && names[0] && strip(node.expression).getText(source) === names[0]) out.givesRole = true;
        if (/^(?:role|roles|licences|licenses)$/.test(name) && PERSON_OBJECT.test(strip(node.expression).getText(source))) { const literals = compared(node).filter((text) => !CHAT.has(text)); if (literals.length) out.roles.push({ literals, place: this.place(node) }); }
        else if (/^support_?session$/i.test(name)) out.marks.push({ name: 'support-session', text: name, held: held(node), on: null, by: null, place: this.place(node) });
        else if (/^[A-Z][A-Z0-9_]+$/.test(name) && /(?:^|\.)env\)?$/.test(node.expression.getText(source)) && ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind >= ts.SyntaxKind.EqualsEqualsToken && node.parent.operatorToken.kind <= ts.SyntaxKind.ExclamationEqualsEqualsToken) out.marks.push({ name: 'feature-flag', text: name, held: held(node), on: null, by: null, place: this.place(node) });
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.EqualsEqualsToken && node.operatorToken.kind <= ts.SyntaxKind.ExclamationEqualsEqualsToken) {
        for (const [one, other] of [[node.left, node.right], [node.right, node.left]] as const) {
          const field = plain(one);
          if (!ts.isPropertyAccessExpression(field) || !(HOLDER.test(field.name.text) || /sponsor/i.test(field.name.text))) continue;
          if (!asks(plain(other))) {
            const value = valueOf(other);
            if (value.param !== null || value.call !== null) out.ties.push({ field: field.name.text, name: /sponsor/i.test(field.name.text) ? 'sponsor' : VENTURE.test(field.getText(source)) ? 'project' : 'person', value, text: squeeze(node.getText(source)), held: held(node), on: rootOf(field), place: this.place(node) });
            continue;
          }
          out.marks.push({ name: /sponsor/i.test(field.name.text) ? 'sponsor' : VENTURE.test(field.getText(source)) ? 'project' : 'person', text: squeeze(node.getText(source)), held: held(node), on: rootOf(field), by: rootOf(other), place: this.place(node) });
          break;
        }
      }
      if (returning(node)) { const value = ts.isReturnStatement(node) ? node.expression : (functionOf(root) as ts.ArrowFunction).body as ts.Expression; if (value) noteReturn(value); }
      if (ts.isReturnStatement(node) && node.expression) { const call = strip(node.expression); const status = ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && /^(?:json|text|body|html)$/.test(call.expression.name.text) && strip(call.expression.expression).getText(source) === 'c' ? call.arguments[1] : undefined; if (status && numeric(status) === null && !ts.isObjectLiteralExpression(strip(status))) out.computed.push(this.place(call)); }
      // A statement kept in a constant of the same file runs where the constant is used.
      if (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) { const kept = this.constants().get(node.text); if (kept && !within(node)) statement(textOf(kept, this.constants()), node, kept, holesOf(kept)); }
      if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || joined(node)) && !(node.parent && joined(node.parent))) {
        const text = textOf(node, this.constants());
        for (const match of text.matchAll(/\b([a-z]\w*)\s*(?:=|\bIN\b)\s*[?(]/g)) out.compared.push(match[1]!);
        out.joins.push(...holesOf(node));
        statement(text, node, node, holesOf(node));
      }
      ts.forEachChild(node, visit);
    };
    /** A `return` of this function itself, and the body of an arrow that has no block. */
    const returning = (node: ts.Node): boolean => {
      if (node === root) { const itself = functionOf(root); return ts.isArrowFunction(itself) && !ts.isBlock(itself.body); }
      if (!ts.isReturnStatement(node)) return false;
      for (let up: ts.Node | undefined = node.parent; up; up = up.parent) if (ts.isFunctionLike(up)) return up === functionOf(root);
      return false;
    };
    const noteReturn = (value: ts.Expression): void => {
      if (refusalIn(value)) return;
      const found = rootOf(value);
      for (const one of found.from === 'either' ? found.of : [found]) if (one.from !== 'literal') out.returns.push(one);
    };
    /** The constant this test is kept in, as in `const sponsor = row.sponsor_user_id === user.id`. */
    const held = (node: ts.Node): string | null => {
      let current: ts.Node = node;
      while (current !== root && current.parent && !ts.isStatement(current) && !isFunction(current)) { if (ts.isVariableDeclaration(current)) return ts.isIdentifier(current.name) ? current.name.text : null; current = current.parent; }
      return null;
    };
    /** Text literals a `.role` read is compared with: `=== 'admin'`, `['a', 'b'].includes(user.role)`. */
    const compared = (node: ts.Expression): string[] => {
      let current: ts.Node = node;
      while (current.parent && (ts.isParenthesizedExpression(current.parent) || ts.isAsExpression(current.parent) || ts.isNonNullExpression(current.parent) || (ts.isBinaryExpression(current.parent) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(current.parent.operatorToken.kind)) || (ts.isCallExpression(current.parent) && ts.isIdentifier(current.parent.expression) && current.parent.expression.text === 'String') || (ts.isPropertyAccessExpression(current.parent) && current.parent.expression === current) || (ts.isCallExpression(current.parent) && current.parent.expression === current && current.parent.arguments.length === 0))) current = current.parent;
      // `String(user.role).toLowerCase()` is the role, written another way.
      for (let up = current.parent as ts.Node | undefined; up; up = current.parent as ts.Node | undefined) {
        if (ts.isCallExpression(up) && ts.isIdentifier(up.expression) && up.expression.text === 'String' && up.arguments[0] === current) current = up;
        else if (ts.isPropertyAccessExpression(up) && /^(?:toLowerCase|trim)$/.test(up.name.text) && ts.isCallExpression(up.parent) && up.parent.expression === up) current = up.parent;
        else break;
      }
      // A role that the caller of this helper names is known here only by the name of the parameter.
      const word = (value: ts.Expression | undefined): string[] => (!value ? [] : ts.isStringLiteralLike(value) ? [value.text] : ts.isIdentifier(value) && value.text !== 'undefined' ? [`the value of ${value.text}`] : []);
      const parent = current.parent as ts.Node | undefined;
      if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === current && parent.name.text === 'includes' && ts.isCallExpression(parent.parent)) return word(parent.parent.arguments[0] && strip(parent.parent.arguments[0]));
      if (parent && ts.isBinaryExpression(parent)) return word(strip(parent.left === current ? parent.right : parent.left));
      if (parent && ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)) { const list = strip(parent.expression.expression); if (ts.isArrayLiteralExpression(list)) return list.elements.filter(ts.isStringLiteralLike).map((element) => element.text); }
      return [];
    };
    visit(root);
  }
}

/** The function a symbol names, also when it is held in a constant. */
function functionOf(root: ts.Node): ts.Node {
  if (!ts.isVariableDeclaration(root) || !root.initializer) return root;
  const value = strip(root.initializer);
  return isFunction(value) ? value : root;
}
function strip(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current) || ts.isSatisfiesExpression(current) || ts.isAwaitExpression(current)) current = current.expression;
  return current;
}
/** Looks through `Number(x)`, `String(x)`, `x.toLowerCase()`, `x.trim()` and `x ?? 0`: the same value, written another way. */
function plain(node: ts.Expression): ts.Expression {
  let current = strip(node);
  for (;;) {
    if (ts.isCallExpression(current) && ts.isIdentifier(current.expression) && /^(?:Number|String|normali[sz]eEmail)$/.test(current.expression.text) && current.arguments[0]) current = strip(current.arguments[0]);
    else if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression) && /^(?:toLowerCase|trim)$/.test(current.expression.name.text)) current = strip(current.expression.expression);
    else if (ts.isBinaryExpression(current) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(current.operatorToken.kind)) current = strip(current.left);
    else return current;
  }
}
/** The same value written another way. Unlike `plain`, it keeps `a ?? b`, since the value can be either. */
function same(node: ts.Expression): ts.Expression {
  let current = strip(node);
  for (;;) {
    if (ts.isCallExpression(current) && ts.isIdentifier(current.expression) && /^(?:Number|String|parseInt|normali[sz]eEmail)$/.test(current.expression.text) && current.arguments[0]) current = strip(current.arguments[0]);
    else if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression) && /^(?:toLowerCase|toUpperCase|trim|toString|slice|catch)$/.test(current.expression.name.text)) current = strip(current.expression.expression);
    else return current;
  }
}
export function readPath(root: Root, path: string[]): Root {
  if (!path.length) return root;
  switch (root.from) {
    // A body is one thing that the caller sends. Its fields are different values.
    case 'request': return { from: 'request', name: `${root.name}.${path.join('.')}` };
    case 'context': case 'param': case 'call': case 'sql': return { ...root, path: [...root.path, ...path] };
    case 'object': { const field = root.fields[path[0]!]; return field ? readPath(field, path.slice(1)) : { from: 'unknown', why: `a field ${path[0]} that the object does not show` }; }
    case 'either': return either(root.of.map((one) => readPath(one, path)));
    default: return root;
  }
}
function either(list: Root[]): Root {
  const seen = new Map(list.flatMap((one) => (one.from === 'either' ? one.of : [one])).map((one) => [JSON.stringify(one), one]));
  // `row ?? null` is the row or nothing, and nothing selects no other row.
  const all = [...seen.values()];
  const told = all.filter((one) => one.from !== 'literal');
  return told.length === 1 ? told[0]! : told.length ? { from: 'either', of: told } : all[0] ?? { from: 'unknown', why: 'no value is given' };
}
const numeric = (node: ts.Expression): number | null => { const value = strip(node); return ts.isNumericLiteral(value) ? Number(value.text) : null; };
/** The constant stands inside a longer text, which is read as a whole. */
const within = (node: ts.Node): boolean => ts.isTemplateSpan(node.parent) || joined(node.parent);
const joined = (node: ts.Node): boolean => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
/** The text of a literal, a template or a `+` chain, with `\u0001` where a value goes in. */
function textOf(node: ts.Node, known: ReadonlyMap<string, ts.Expression> = NONE, depth = 3): string {
  const inner = (part: ts.Node): string => textOf(part, known, depth);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((part) => inner(part.expression) + part.literal.text).join('');
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return inner(node.left) + inner(node.right);
  if (ts.isParenthesizedExpression(node)) return inner(node.expression);
  // `${SELECT_ROW} WHERE uid = ?`: the text constant stands there as it is written.
  const kept = ts.isIdentifier(node) && depth > 0 ? known.get(node.text) : undefined;
  return kept ? textOf(kept, known, depth - 1) : '\u0001';
}
const NONE: ReadonlyMap<string, ts.Expression> = new Map();
