/**
 * What one function's own text says about refusing, writing and calling out.
 *
 * Read from the syntax tree of one file. Nothing is inferred from a name alone:
 * a refusal needs an HTTP error status or an `ok: false` result in the source,
 * and a decision needs a condition that returns or throws it.
 */
import ts from 'typescript';
import { sqlClauses, type SqlClause, type SqlSlot } from '../../graph/index.ts';
import { givenTo, slotsOf } from './statements.ts';
import { functionOf, isAnswer, isFunction, namesAsker, strip, valuesIn, type CallKey, type Place, type Root, type Values } from './values.ts';

export type { CallKey, Place, Root } from './values.ts';

/**
 * What somebody was denied: a row that was not found, a comparison with its holder that failed, or a call that said no.
 * `as` is how the call says it: with nothing, with `ok: false`, or with a word or an answer that tells why.
 */
export type Denied = { on: 'row' | 'mark'; at: number } | { on: 'call'; key: CallKey; as: No };
export type No = 'nothing' | 'not-ok' | 'word';
export interface Shown { /** Denied one of these, the request surely ends here. */ sure: Denied[]; /** Denied one of these, it may end here. */ open: Denied[] }
export interface RefusalFact {
  /** Worked out from the test itself, for whom it is true. */
  shown: Shown;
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
/** Where a value comes from: the person who asks, a parameter of this function, or one call. */
export interface ValueFact { asker: boolean; param: string | null; call: CallKey | null; /** Start of the name itself, when the value is only a name. */ name: number | null; root: Root }
/** A record's holder compared with a value whose origin is not written in the comparison. */
export interface TieFact { field: string; name: 'person' | 'project' | 'sponsor'; value: ValueFact; text: string; held: string | null; /** Where the record comes from, with the field that is compared. */ on: Root; place: Place }
export interface ExitFact { condition: string; /** 200 to 399 when the source shows it. */ status: number | null; /** It hands the request on, as `return next()` does. */ passes: boolean; /** In a `catch`. */ caught: boolean; /** Calls the returned value came from. */ via: CallKey[]; /** The refusal at the same place, which another function may write. */ at: number; /** Only one of several answers. */ mixed: boolean; place: Place }
export interface SqlFactOf extends SqlClause { place: Place; /** Start of the text where the statement is made. */ at: number; /** Each mark of the text with its column and what it can get. Null when no values were found that fit the text. */ slots: (SqlSlot & { root: Root; loose?: true })[] | null; /** Values that go into a part made at run time, so their column is not known. */ unplaced: number; /** What `prepare` is called on. Null when no `prepare` was found. */ on: Root | null; /** Values given to the statement, in order; empty when they are not written beside it. */ binds: ValueFact[]; /** Calls whose text is put into the statement, as in `WHERE uid = ? AND ${scope.sql}`. */ holes: CallKey[]; /** Columns that tie a row to somebody, from the text those calls give. Filled in by the loader. */ scoped: string[]; /** For an insert that can change a row that is there: the columns that find it, null when they are not written, and the condition on it. */ upsert: { key: string[] | null; where: string } | null }
export interface FunctionFacts {
  place: Place;
  /** Where each function starts that these facts were read from. A route can name several. */
  starts: number[];
  /** The route gives this function to a wrapper, as in `write(async (c, user) => …)`: the call, and which argument it is. */
  handedTo: { key: CallKey; slot: number } | null;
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
  /** What a call of this function gives to somebody who was denied one of these. */
  says: { denied: Denied; as: No }[];
  /** Calls whose result is used without waiting for it. */
  unawaited: CallKey[];
  /** `try { tried } finally { after }`, `tried.finally(after)` and a `catch`: what stands after can run when something was refused before it. */
  finals: { tried: Place; after: Place }[];
  /** Where the values it returns come from. Refusals, null and plain words are left out. */
  returns: Root[];
  /** It can also give null, a plain word or another fixed value. Those are not in `returns`. */
  fixed: boolean;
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
const CODE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/** Roles of chat messages. They say nothing about a person. */
const CHAT = new Set(['system', 'assistant', 'user', 'tool', 'developer']);
/** Whose role counts: the person who asks, or their membership. The role of an agent or a message is not a permission. */
const PERSON_OBJECT = /(?:^|[.'"_]|\b)(?:user|me|viewer|actor|caller|member|membership|requester|principal)(?:['"]\))?[?!]*$/i;
/** `waived_by` and `saved_by` say who did something, which is no right to the record. */
const HOLDER = /(?:^|_)(?:id|uid|email)$|(?:^|_)(?:created|owned|uploaded|submitted|requested)_by$|(?:user|owner|founder|reviewer|sender|member|author|creator|partner|advisor)(?:Id|Uid)$|^createdBy$/;
/** A record that is the venture itself, so that its holder is the venture's own person. */
const VENTURE = /(?:^|\.)(?:project|venture)[!?]*\.\w+$/i;

/** A role, a field or a function that says somebody works for the platform. */
const STAFF = /^(?:is|has|as)?_?(?:super|platform|system|global)?_?(?:admin|administrator|staff|superuser)(?:_?(?:role|user))?$/i;
const STAFF_LIST = /^(?:SUPER_?|PLATFORM_?)?(?:ADMINS?|STAFF)(?:_?(?:AND|OR)_?(?:ADMINS?|STAFF))?(?:_?ROLES?)?$/i;
/** `canEdit`, `isMember`, `hasAccess`: a function that gives a right to a record. */
const givesRight = (name: string): boolean => {
  const words = name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split('_').filter(Boolean);
  return words.some((word) => /^(?:can|may|is|has|owns?)$/.test(word)) && words.some((word) => /^(?:read|view|see|edit|write|manage|access|update|delete|owns?|owner|member|admin|permission|act)$/.test(word)) && !words.some((word) => /^(?:not|non|no|cannot|never|denied|blocked|banned)$/.test(word));
};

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
    const out: FunctionFacts = { returns: [], says: [], unawaited: [], finals: [], fixed: false, handedTo: this.wrapperOf(roots.at(-1)), starts: roots.map((root) => this.bytes[root.getStart(this.source)]!), words: [], compared: [], joins: [], rest: false, params: [], ties: [], roleCalls: [], givesRole: false, place: roots[0] ? this.place(roots[0]) : { startLine: 0, endLine: 0, startByte, endByte }, text: roots.map((root) => root.getText(this.source)).join('\n'), async: roots.some((root) => ts.canHaveModifiers(functionOf(root)) && (ts.getModifiers(functionOf(root) as ts.HasModifiers) ?? []).some((item) => item.kind === ts.SyntaxKind.AsyncKeyword)), constants: this.used(roots), loops: [], refusals: [], calls: [], sql: [], external: [], roles: [], marks: [], computed: [], gates: [], feeds: [], dynamic: 0, exits: [], leaves: [], throwing: [] };
    for (const root of roots) this.read(root, out);
    return out;
  }

  private wrapperOf(root: ts.Node | undefined): FunctionFacts['handedTo'] {
    let node = root;
    while (node?.parent && (ts.isParenthesizedExpression(node.parent) || ts.isAsExpression(node.parent))) node = node.parent;
    const call = node?.parent;
    return node && call && ts.isCallExpression(call) && ts.isIdentifier(call.expression) ? { key: this.key(call), slot: call.arguments.indexOf(node as ts.Expression) } : null;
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

  private readonly readings = new Map<ts.Node, Values>();
  /** The names of one function, read once. A function inside of it can use them. */
  private valuesOf(root: ts.Node, own: ReadonlySet<ts.Node> = ownOf(root)): Values {
    const known = this.readings.get(root);
    if (known) return known;
    let around: Values | null | undefined;
    const outside = (): Values | null => {
      let up: ts.Node | undefined = root.parent;
      while (up && !ts.isFunctionLike(up)) up = up.parent;
      if (!up) return null;
      // `const f = () => {…}` is one symbol, and so is a callback of a call.
      let holder: ts.Node = up;
      while (ts.isParenthesizedExpression(holder.parent)) holder = holder.parent;
      if (ts.isVariableDeclaration(holder.parent) && functionOf(holder.parent) === up) return this.valuesOf(holder.parent);
      if (ts.isFunctionDeclaration(up)) return this.valuesOf(up);
      // Any other callback belongs to the function it is written in, unless it stands at the top of the file.
      let next: ts.Node | undefined = up.parent;
      while (next && !ts.isFunctionLike(next)) next = next.parent;
      return this.valuesOf(next ? this.symbolOf(up) : up);
    };
    const made = valuesIn({
      root, source: this.source, own, separate: (node) => apart(node, root), key: (node) => this.key(node), place: (node) => this.place(node), byte: (node) => this.bytes[node.getStart(this.source)]!,
      top: (name) => this.values().has(name) || this.constants().has(name), text: (node) => textOf(node, this.constants()), named: (node) => this.functionNamed(node), around: () => (around === undefined ? (around = outside()) : around),
    });
    this.readings.set(root, made);
    return made;
  }
  /** The function that a name stands for, from the place where it is used. */
  private functionNamed(node: ts.Identifier): Values | null {
    for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
      if (!ts.isBlock(at) && !ts.isSourceFile(at)) { if (ts.isFunctionLike(at) && at.parameters.some((item) => ts.isIdentifier(item.name) && item.name.text === node.text)) return null; continue; }
      for (const statement of at.statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name?.text === node.text) return this.valuesOf(statement);
        const item = ts.isVariableStatement(statement) ? statement.declarationList.declarations.find((one) => ts.isIdentifier(one.name) && one.name.text === node.text) : undefined;
        if (item) return functionOf(item) === item ? null : this.valuesOf(item);
      }
    }
    return null;
  }
  /** The outermost callback, or the nearest function with a name, that holds this one. */
  private symbolOf(node: ts.Node): ts.Node {
    let last = node;
    for (let at: ts.Node | undefined = node; at; at = at.parent) if (ts.isFunctionLike(at)) { last = at; if (ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at) || (ts.isVariableDeclaration(at.parent) && functionOf(at.parent) === at)) return ts.isVariableDeclaration(at.parent) ? at.parent : at; }
    return last;
  }

  private read(root: ts.Node, out: FunctionFacts): void {
    const source = this.source;
    /** Names bound in this function, and the calls their value came from. */
    const origins = new Map<string, Origin>();
    const separate = (node: ts.Node): boolean => apart(node, root);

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
    const collect = (node: ts.Node): void => {
      if (separate(node)) return;
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) values.set(node.name.text, [...(values.get(node.name.text) ?? []), node.initializer]);
      if (ts.isVariableDeclaration(node) && node.initializer) bind(node.name, callsIn(node.initializer));
      else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) bind(node.left, callsIn(node.right));
      ts.forEachChild(node, collect);
    };
    collect(root);

    const own = ownOf(root);
    const outer = functionOf(root);
    const given = new Set(own.size > 2 || (own.size === 2 && outer === root) ? ('parameters' in outer ? (outer as ts.FunctionLikeDeclaration).parameters : []).flatMap((item) => (ts.isIdentifier(item.name) ? [item.name.text] : [])) : []);

    const names = ('parameters' in outer ? [...(outer as ts.FunctionLikeDeclaration).parameters] : []).map((item) => (ts.isIdentifier(item.name) ? item.name.text : null));
    out.params = names;
    const read = this.valuesOf(root, own);
    const { rootOf, later, unread } = read;
    out.rest = 'parameters' in outer && (outer as ts.FunctionLikeDeclaration).parameters.at(-1)?.dotDotDotToken !== undefined;
    /** The value is named like the person who asks, and nothing here shows that it is something else. */
    const asks = (node: ts.Expression): boolean => { if (!namesAsker(node.getText(source))) return false; const root = rootOf(node); return !(root.from === 'either' ? root.of : [root]).some((one) => one.from === 'sql' || one.from === 'request' || one.from === 'literal' || one.from === 'config'); };
    const valueOf = (node: ts.Expression): ValueFact => {
      const value = plain(node);
      let base: ts.Expression = value;
      while (ts.isPropertyAccessExpression(base)) base = strip(base.expression);
      const from = ts.isIdentifier(base) ? [...(origins.get(base.text)?.keys ?? [])] : ts.isCallExpression(base) ? [this.key(base)] : [];
      const param = ts.isIdentifier(value) && names.includes(value.text) && !from.length ? value.text : null;
      return { asker: asks(value), param, call: from.length === 1 ? from[0]! : null, name: ts.isIdentifier(value) ? this.bytes[value.getStart(source)]! : null, root: ts.isSpreadElement(node) ? unread('statement', 'a list of values', node) : rootOf(node) };
    };
    /** `...common` as its own values, when `common` is one list that is written out. */
    const spread = (list: readonly ts.Expression[], depth = 3): ts.Expression[] => list.flatMap((item) => {
      if (!ts.isSpreadElement(item) || depth === 0) return [item];
      const value = strip(item.expression);
      // A list that something is added to later is not the one that is written here.
      const one = strip((ts.isIdentifier(value) ? read.onlyValue(value) : null) ?? value);
      return ts.isArrayLiteralExpression(one) ? spread(one.elements, depth - 1) : [item];
    });
    /** What `.bind(…)` or the holes of a tagged template give to the statement at `node`. */
    const bindsOf = (node: ts.Node): ValueFact[] => {
      const parent = node.parent;
      if (ts.isTaggedTemplateExpression(parent) && parent.template === node && ts.isTemplateExpression(node)) return node.templateSpans.map((span) => valueOf(span.expression));
      if (!ts.isCallExpression(parent)) {
        // `const text = own ? 'A' : 'B'; DB.prepare(text).bind(…)`, when only one statement is made from it.
        let up: ts.Node = node;
        while (ts.isParenthesizedExpression(up.parent) || (ts.isConditionalExpression(up.parent) && up.parent.condition !== up)) up = up.parent;
        const kept = ts.isVariableDeclaration(up.parent) && ts.isIdentifier(up.parent.name) ? up.parent.name : null;
        const name = kept?.text ?? null;
        const uses = kept === null || read.lookup(kept)?.given.length !== 1 ? [] : later('prepare').filter((call) => { const text = call.arguments[0] && strip(call.arguments[0]); return text && ts.isIdentifier(text) && text.text === name; });
        return uses.length === 1 ? bindsOf(uses[0]!.arguments[0]!) : [];
      }
      const method = ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) && parent.expression.name.text === 'prepare' ? parent.parent : null;
      if (method && ts.isPropertyAccessExpression(method) && method.name.text === 'bind' && ts.isCallExpression(method.parent)) return spread(method.parent.arguments).map(valueOf);
      // `const save = DB.prepare(…); await save.bind(…).run()`: one use only, or the values of one would stand for the other.
      const kept = method?.parent && ts.isVariableDeclaration(method.parent) && ts.isIdentifier(method.parent.name) ? method.parent.name.text : null;
      const uses = kept === null ? [] : later('bind').filter((call) => ts.isIdentifier(strip((call.expression as ts.PropertyAccessExpression).expression)) && (strip((call.expression as ts.PropertyAccessExpression).expression) as ts.Identifier).text === kept);
      return uses.length === 1 ? spread(uses[0]!.arguments).map(valueOf) : [];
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
      // Every `${x}` of a tagged template is a value, also when it is a text that is written there.
      const tagged = ts.isTaggedTemplateExpression(at.parent) && ts.isTemplateExpression(at);
      const ways = givenTo(at, read);
      const placed = slotsOf(tagged ? at.head.text + at.templateSpans.map((span) => `\u0001${span.literal.text}`).join('') : textOf(at, this.constants(), 3, (name) => read.onlyValue(name)), ways.length ? ways : [[]], ts.isTaggedTemplateExpression(at.parent));
      for (const clause of clauses) out.sql.push({ ...clause, place: this.place(stands), at: this.bytes[at.getStart(source)]!, binds, slots: placed?.slots ?? null, unplaced: placed?.unplaced ?? 0, on: receiverOf(at), holes, scoped: [], upsert: clause.conflict === 'update' || clause.conflict === 'replace' ? upsertOf(text) : null });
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
    const leading = (node: ts.Node): { tests: Test[]; text: string; full: string; names: string[]; keys: Origin; direct: Set<CallKey>; avoidable: boolean } | null => {
      const parts: string[] = [];
      const tests: Test[] = [];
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
        const add = (test: ts.Expression, negated: boolean): void => { tests.unshift({ test, is: !negated }); parts.unshift(negated ? `not (${test.getText(source)})` : test.getText(source)); merge(keys, callsIn(test)); written(test); named(test); if (!negated) all.push(...together(test)); };
        if (ts.isIfStatement(parent) && current !== parent.expression) add(parent.expression, current === parent.elseStatement);
        else if (ts.isConditionalExpression(parent) && current !== parent.condition) add(parent.condition, current === parent.whenFalse);
        else if (ts.isBinaryExpression(parent) && current === parent.right && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind)) add(parent.left, parent.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken);
        else if (ts.isCatchClause(parent)) { tests.unshift(null); parts.unshift('an error was thrown'); }
        else if (ts.isCaseClause(parent) && current !== parent.expression) { add(parent.expression, false); tests[0] = null; }
        else if (ts.isDefaultClause(parent) && current !== parent) tests.unshift(null);
        current = parent;
      }
      return parts.length ? { tests, text: squeeze(parts.join(' && ')), full: parts.join(' && '), names, keys, direct, avoidable: all.some(ofCaller) && !all.every(ofCaller) } : null;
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
        if ((ts.isIfStatement(parent) && current !== parent.expression) || (ts.isConditionalExpression(parent) && current !== parent.condition) || ts.isCatchClause(parent) || ts.isCaseOrDefaultClause(parent) || ts.isIterationStatement(parent, false) || (isFunction(parent) && !own.has(parent))
          || (ts.isBinaryExpression(parent) && current === parent.right && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind))) conditional = true;
        if (ts.isTryStatement(parent) && current === parent.tryBlock && parent.catchClause) { const by = passedOn(parent.catchClause); if (by) catchers.push(this.key(by)); else { caught = true; if (!ends(parent.catchClause.block)) resumes = true; } }
        // `.catch(…)`, a second function of `.then`, and a list whose other promises can answer for this one.
        if ((ts.isPropertyAccessExpression(parent) && ts.isCallExpression(parent.parent) && (parent.name.text === 'catch' || (parent.name.text === 'then' && parent.parent.arguments.length > 1)))
          || (ts.isCallExpression(parent) && current !== parent.expression && /^Promise\.(?:allSettled|any|race)$/.test(parent.expression.getText(source)))) { caught = true; resumes = true; }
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
    const waiting: { shown: Shown; tests: Test[] }[] = [];
    const refuse = (expression: ts.Expression, thrown: boolean): void => {
      for (const value of outcomes(expression)) {
        const written = refusalIn(value);
        const test = leading(value);
        const shown: Shown = { sure: [], open: [] };
        // A `return` in a callback ends the callback, and a test in a `case` or a `catch` is met on some ways only.
        waiting.push({ shown, tests: mine(value) ? test?.tests ?? [] : [null, ...(test?.tests ?? [])] });
        const base = { shown, condition: test?.text ?? null, avoidable: test?.avoidable ?? false, decidedBy: [...(test?.keys.keys ?? [])].sort(), direct: [...(test?.direct ?? [])].sort(), inputs: [...(test?.keys.inputs ?? [])].sort(), codes: {}, message: null, thrown, reads: test ? [...new Set(test.names)].flatMap((name) => values.get(name) ?? []).map((item) => this.place(item)) : [], made: thrown ? (ts.isNewExpression(value) ? value.expression.getText(source) : ts.isCallExpression(value) ? 'Response' : null) : null, ...(({ caught, resumes, catchers }) => ({ caught, resumes, catchers }))(wrapped(value)), returnedAt: thrown ? null : this.place(expression.parent).startByte, place: this.place(value) };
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
      // `return bad ? c.json(…) : row`: the caller reads a value only from what is not an answer.
      for (const end of outcomes(value)) {
        if (refusalIn(end) || isAnswer(end, source)) continue;
        const found = rootOf(end);
        for (const one of found.from === 'either' ? found.of : [found]) if (one.from === 'literal') out.fixed = true; else out.returns.push(one);
      }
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
    this.deny(root, out, waiting, { read, own, asks, leading: (node) => leading(node)?.tests ?? [], refusal: (node) => refusalIn(node), mine });
  }

  /** Fills in for whom each refusal is met, and what the function gives to them. Only a test that is surely true counts as `sure`. */
  private deny(root: ts.Node, out: FunctionFacts, waiting: readonly { shown: Shown; tests: Test[] }[], by: { read: Values; own: ReadonlySet<ts.Node>; asks(node: ts.Expression): boolean; leading(node: ts.Node): Test[]; refusal(node: ts.Node): { status: number | null } | null; mine(node: ts.Node): boolean }): void {
    const { source } = this;
    const { read } = by;
    const byte = (node: ts.Node): number => this.bytes[node.getStart(source)]!;
    const ends: { value: ts.Expression | null; tests: Test[] }[] = [];
    const texts = new Map<number, { method: string; always: boolean }>();
    const calls = new Map<CallKey, ts.CallExpression>();
    const seek = (node: ts.Node): void => {
      if (apart(node, root)) return;
      if (ts.isReturnStatement(node) && by.mine(node)) ends.push({ value: node.expression ?? null, tests: by.leading(node) });
      if (ts.isThrowStatement(node) && by.mine(node)) ends.push({ value: null, tests: by.leading(node) });
      if (ts.isTryStatement(node) && node.finallyBlock) out.finals.push({ tried: this.place(node.tryBlock), after: this.place(node.finallyBlock) });
      if (ts.isTryStatement(node) && node.catchClause) out.finals.push({ tried: this.place(node.tryBlock), after: this.place(node.catchClause) });
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'finally' && node.arguments[0]) out.finals.push({ tried: this.place(node.expression.expression), after: this.place(node.arguments[0]) });
      if (ts.isCallExpression(node)) {
        calls.set(this.key(node), node);
        const method = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : '';
        if (['first', 'all', 'run', 'raw'].includes(method)) for (const at of read.prepared((node.expression as ts.PropertyAccessExpression).expression) ?? []) texts.set(at, { method, always: texts.get(at)?.always ?? false });
      }
      if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || joined(node) || ts.isIdentifier(node)) { const kept = ts.isIdentifier(node) ? this.constants().get(node.text) : node; const text = kept ? textOf(kept, this.constants()) : ''; if (alwaysThere(text)) texts.set(byte(node), { method: texts.get(byte(node))?.method ?? '', always: true }); }
      ts.forEachChild(node, seek);
    };
    const fn = functionOf(root);
    if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) ends.push({ value: fn.body, tests: [] });
    seek(root);
    const always = (at: number): boolean => texts.get(at)?.always ?? false;

    /** Somebody waits for the result: here, or where the name is used that keeps it. */
    const waited = (node: ts.Node): boolean => {
      for (let at = node; at.parent; at = at.parent) {
        const up = at.parent;
        if (ts.isAwaitExpression(up) || ts.isReturnStatement(up) || (ts.isArrowFunction(up) && up.body === at)) return true;
        if (ts.isVariableDeclaration(up)) return ts.isIdentifier(up.name) && new RegExp(`await\\s+\\(?${up.name.text}\\b(?!\\s*\\.\\s*(?:catch|then)\\b)|await Promise\\.all\\([^;]*\\b${up.name.text}\\b`).test(out.text);
        if (ts.isStatement(up) || (ts.isFunctionLike(up) && !by.own.has(up))) return false;
      }
      return false;
    };
    for (const [key, node] of calls) if (!waited(node)) out.unawaited.push(key);

    /** Where a value stands: its row, its call or the name in the request. */
    const base = (node: ts.Expression): string[] => { const all = (one: Root): string[] => (one.from === 'sql' ? [`sql ${one.at}`] : one.from === 'call' ? [`call ${one.key}`] : one.from === 'request' ? [`request ${one.name}`] : one.from === 'param' ? [`param ${one.index}`] : one.from === 'either' ? one.of.flatMap(all) : one.from === 'outer' ? all(one.of).map((text) => `outer ${text}`) : []); return all(read.rootOf(node)); };
    const about = (denied: Denied): ReadonlySet<string> => {
      if (denied.on === 'call') return new Set((calls.get(denied.key)?.arguments ?? []).flatMap((one) => base(one)));
      if (denied.on === 'row') return new Set([`sql ${denied.at}`, ...out.sql.filter((sql) => sql.at === denied.at).flatMap((sql) => sql.binds.flatMap((one) => (one.root.from === 'request' ? [`request ${one.root.name}`] : one.root.from === 'param' ? [`param ${one.root.index}`] : [])))]);
      const mark = [...out.marks, ...out.ties].find((one) => one.place.startByte === denied.at)?.on;
      return new Set(mark?.from === 'sql' ? [`sql ${mark.at}`] : mark?.from === 'call' ? [`call ${mark.key}`] : mark?.from === 'param' ? [`param ${mark.index}`] : []);
    };
    /** The last tests looked at what was denied, whatever came of it. */
    let met = false;
    /** What an expression comes to for somebody who was denied. Any other right is taken as not held, and what is not known stays `null`. */
    const value = (given: ts.Expression, denied: Denied, near: ReadonlySet<string>, depth = 12): Come => {
      const node = strip(given);
      if (depth < 0) return null;
      const next = (one: ts.Expression): Come => value(one, denied, near, depth - 1);
      if (denied.on === 'mark' && byte(node) === denied.at && ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.EqualsEqualsToken && node.operatorToken.kind <= ts.SyntaxKind.ExclamationEqualsEqualsToken) { met = true; return /^!/.test(node.operatorToken.getText(source)) ? 'yes' : 'no'; }
      if (ts.isStringLiteralLike(node)) return node.text ? 'word' : 'null';
      if (ts.isNumericLiteral(node)) return Number(node.text) ? 'yes' : 'zero';
      if (node.kind === ts.SyntaxKind.TrueKeyword) return 'yes';
      if (node.kind === ts.SyntaxKind.FalseKeyword) return 'no';
      if (node.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(node) && node.text === 'undefined')) return 'null';
      if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) { const is = holds(next(node.operand)); return is === null ? null : is ? 'no' : 'yes'; }
      if (ts.isConditionalExpression(node)) { const is = holds(next(node.condition)); const [one, other] = [next(node.whenTrue), next(node.whenFalse)]; return is === null ? (one === other ? one : null) : is ? one : other; }
      if (ts.isObjectLiteralExpression(node)) { const refused = by.refusal(node); const ok = node.properties.find((one): one is ts.PropertyAssignment => ts.isPropertyAssignment(one) && /^(?:ok|allowed)$/.test(one.name.getText(source))); return ok ? (holds(next(ok.initializer)) === false ? 'not-ok' : null) : refused ? 'word' : 'yes'; }
      if (ts.isArrayLiteralExpression(node)) return 'yes';
      if (ts.isBinaryExpression(node)) {
        const kind = node.operatorToken.kind;
        const [one, other] = [next(node.left), next(node.right)];
        const [left, right] = [holds(one), holds(other)];
        if (kind === ts.SyntaxKind.AmpersandAmpersandToken) return left === false ? one : left ? other : right === false ? 'no' : null;
        if (kind === ts.SyntaxKind.BarBarToken) return left ? one : left === false ? other : right ? 'yes' : null;
        if (kind === ts.SyntaxKind.QuestionQuestionToken) return one === 'null' ? other : one;
        const sign = node.operatorToken.getText(source);
        if (/^[!=]==?$/.test(sign)) {
          const same = alike(one, other) ?? ((one === 'null' && by.asks(node.right)) || (other === 'null' && by.asks(node.left)) || staffWord(node.left, node.right) || staffWord(node.right, node.left) ? false : null);
          return same === null ? null : same === (sign[0] === '=') ? 'yes' : 'no';
        }
        const [a, b] = [amount(node.left, one), amount(node.right, other)];
        if (a === null || b === null) return null;
        return (sign === '<' ? a < b : sign === '<=' ? a <= b : sign === '>' ? a > b : sign === '>=' ? a >= b : null) === null ? null : (sign === '<' ? a < b : sign === '<=' ? a <= b : sign === '>' ? a > b : a >= b) ? 'yes' : 'no';
      }
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const name = ts.isPropertyAccessExpression(node) ? node.name.text : '[]';
        const on = next(node.expression);
        if (on === 'null') return 'null';
        if (on === 'counts') return 'zero';
        if (on === 'answer') return name === 'results' ? 'empty' : null;
        if (on === 'empty') return name === 'length' ? 'zero' : name === '[]' ? 'null' : null;
        if (on === 'not-ok') return /^(?:ok|allowed)$/.test(name) ? 'no' : /^(?:status|code|error|reason|refused|response)$/.test(name) ? 'word' : null;
        if (mightRight(node)) return 'no';
        return fromRoot(node, denied, near);
      }
      if (ts.isIdentifier(node)) {
        if (/^(?:user|me|viewer|actor|caller)$/.test(node.text) && !fromRoot(node, denied, near)) return 'yes';
        const only = read.onlyValue(node);
        return only ? next(only) : fromRoot(node, denied, near);
      }
      if (ts.isCallExpression(node)) {
        if (denied.on === 'call' && this.key(node) === denied.key) { met = true; return denied.as === 'nothing' ? 'null' : denied.as; }
        const text = node.expression.getText(source);
        if (/^(?:Number|String|Boolean|parseInt)$/.test(text) && node.arguments[0]) { const inner = next(node.arguments[0]); return text === 'Boolean' ? (holds(inner) === null ? null : holds(inner) ? 'yes' : 'no') : text === 'String' ? (inner === 'word' ? inner : null) : inner === 'null' ? 'zero' : inner; }
        if (text === 'Promise.all') return 'yes';
        const method = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : '';
        const on = method ? (node.expression as ts.PropertyAccessExpression).expression : null;
        if (on && denied.on === 'row' && ['first', 'all', 'raw'].includes(method) && read.prepared(on)?.includes(denied.at)) {
          met = true;
          if (!waited(node)) return null;
          return method === 'all' ? (always(denied.at) ? null : 'answer') : method === 'raw' ? 'empty' : always(denied.at) ? (node.arguments.length ? 'zero' : 'counts') : 'null';
        }
        if (on && method === 'catch') return next(on);
        if (on && !['first', 'all', 'raw', 'run'].includes(method)) {
          const list = next(on);
          if (list === 'empty') return /^(?:some|includes)$/.test(method) ? 'no' : /^(?:find|at|pop|shift|findLast)$/.test(method) ? 'null' : /^(?:map|filter|sort|slice|flatMap)$/.test(method) ? 'empty' : null;
          if (list === 'null') return 'null';
        }
        const refused = by.refusal(node);
        if (refused || isAnswer(node, source)) return refused ? 'word' : null;
        return mightRight(node, near) ? 'no' : null;
      }
      if (ts.isNewExpression(node)) return by.refusal(node) ? 'word' : 'yes';
      return null;
    };
    /** `user.role`, `String(me.role).toLowerCase()`, `roleOf(user)`. */
    const roleOf = (given: ts.Expression): boolean => {
      const node = plain(given);
      if (ts.isIdentifier(node)) { const only = read.onlyValue(node); return only !== null && roleOf(only); }
      if (ts.isCallExpression(node)) return /^(?:role|roleOf|getRole|userRole)$/.test(node.expression.getText(source)) && node.arguments.some(whoAsks);
      return ts.isPropertyAccessExpression(node) && /^(?:role|roles)$/.test(node.name.text) && ofPerson(node);
    };
    const whoAsks = (one: ts.Expression): boolean => /^(?:user|me|viewer|actor|caller)$/.test(strip(one).getText(source)) || by.asks(one);
    const ofPerson = (node: ts.PropertyAccessExpression): boolean => PERSON_OBJECT.test(strip(node.expression).getText(source)) && !['sql', 'request'].includes(read.rootOf(node).from);
    const staffText = (node: ts.Expression | undefined): boolean => node !== undefined && ts.isStringLiteralLike(strip(node)) && STAFF.test((strip(node) as ts.StringLiteralLike).text);
    const staffWord = (role: ts.Expression, word: ts.Expression): boolean => staffText(word) && roleOf(role);
    /**
     * A right of who asks that is seen to be one: `user.is_admin`, `isStaff(user)`, `['admin', 'staff'].includes(user.role)`, or a check of the record at hand,
     * as `canEdit(row, user)`. Any other field or call, such as `user.plan` or `isGuest(user)`, may be true of everybody.
     */
    const mightRight = (given: ts.Expression, near?: ReadonlySet<string>): boolean => {
      const node = strip(given);
      if (ts.isPropertyAccessExpression(node)) return STAFF.test(node.name.text) && ofPerson(node);
      if (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) return mightRight(node.left, near);
      if (!ts.isCallExpression(node)) return false;
      const inside = ts.isPropertyAccessExpression(node.expression) ? strip(node.expression.expression) : null;
      const name = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText(source);
      if (inside && /^(?:includes|has)$/.test(name) && node.arguments.length === 1) return staffWord(inside, node.arguments[0]!) || (roleOf(node.arguments[0]!) && (ts.isArrayLiteralExpression(inside) ? inside.elements.length > 0 && inside.elements.every(staffText) : STAFF_LIST.test(inside.getText(source))));
      if (!node.arguments.some(whoAsks) && !(inside && whoAsks(inside))) return false;
      const others = node.arguments.filter((one) => !whoAsks(one)).map(base);
      return others.every((one) => one.every((text) => near?.has(text) ?? false)) && (STAFF.test(name) || (givesRight(name) && others.some((one) => one.length > 0)));
    };
    /** A name that is taken apart, as in `const { ok } = await check()` or `const [row] = …`. */
    const fromRoot = (node: ts.Expression, denied: Denied, near: ReadonlySet<string>): Come => {
      const found = read.rootOf(node);
      if (denied.on === 'call' && found.from === 'call' && found.key === denied.key) { met = true; return denied.as === 'nothing' ? 'null' : !found.path.length ? denied.as : /^(?:ok|allowed)$/.test(found.path.join('.')) && denied.as === 'not-ok' ? 'no' : null; }
      if (denied.on === 'row' && found.from === 'sql' && found.at === denied.at) {
        met = true;
        if (found.path.includes('[]')) return null;
        const kind = texts.get(denied.at);
        if (kind?.method === 'all') return found.path.at(-1) === '()' ? 'answer' : found.path.at(-1) === 'results' ? 'empty' : null;
        return kind?.method !== 'first' ? null : !kind.always ? 'null' : found.path.length ? 'zero' : 'counts';
      }
      // Compared with its holder, the row itself was found.
      if (denied.on === 'mark' && (found.from === 'sql' || found.from === 'call' || found.from === 'param') && !found.path.length && near.has(found.from === 'sql' ? `sql ${found.at}` : found.from === 'call' ? `call ${found.key}` : `param ${found.index}`)) return 'yes';
      return null;
    };
    const amount = (node: ts.Expression, come: Come): number | null => { const one = numeric(node); return one ?? (come === 'zero' ? 0 : null); };
    /** Every test on the way holds: yes, no, or not known. */
    const reached = (tests: readonly Test[], denied: Denied, near: ReadonlySet<string>): boolean | null => {
      let sure = true;
      for (const one of tests) { const is = one ? holds(value(one.test, denied, near)) : null; if (is !== null && is !== one!.is) return false; if (is === null) sure = false; }
      return sure ? true : null;
    };
    const all: Denied[] = [...new Set(out.sql.filter((sql) => sql.op === 'select').map((sql) => sql.at))].map((at): Denied => ({ on: 'row', at }));
    all.push(...[...new Set([...out.marks.filter((mark) => mark.on), ...out.ties].map((mark) => mark.place.startByte))].map((at): Denied => ({ on: 'mark', at })));
    const deciding = new Set([...out.refusals, ...out.words].flatMap((one) => [...one.decidedBy, ...one.inputs]).concat(out.gates));
    for (const key of deciding) if (calls.has(key)) for (const as of ['nothing', 'not-ok', 'word'] as const) all.push({ on: 'call', key, as });
    for (const denied of all) {
      const near = about(denied);
      for (const { shown, tests } of waiting) { if (!tests.length) continue; met = false; const is = reached(tests, denied, near); if (is === true) shown.sure.push(denied); else if (is === null && met) shown.open.push(denied); }
      // The ways out in their order. The first one that is surely taken ends the function.
      const given = new Set<No | null>();
      let ended = false;
      for (const { value: end, tests } of ends) {
        const is = reached(tests, denied, near);
        if (is === false) continue;
        const come = end ? value(end, denied, near) : 'null';
        if (end || is === true) given.add(come === 'word' || come === 'not-ok' ? come : holds(come) === false ? 'nothing' : null);
        if (is === true) { ended = true; break; }
      }
      if (!ended) given.add('nothing');
      const [only, more] = [...given];
      if (only && more === undefined) out.says.push({ denied, as: only });
    }
  }
}
type Test = { test: ts.Expression; is: boolean } | null;
/** What an expression comes to. `counts` is the one row of a count, `answer` what `.all()` gives, `empty` a list with nothing in it. */
type Come = 'null' | 'zero' | 'no' | 'yes' | 'word' | 'not-ok' | 'counts' | 'answer' | 'empty' | null;
const holds = (come: Come): boolean | null => (come === null ? null : !['null', 'zero', 'no'].includes(come));
/** Whether two values are the same one. A person or a text that is known to be there is not nothing. */
const alike = (one: Come, other: Come): boolean | null => {
  if (one === null || other === null) return null;
  const plain = ['null', 'zero', 'no'];
  if (plain.includes(one) || plain.includes(other)) return one === other;
  return null;
};
/** `SELECT COUNT(*) …` and `SELECT EXISTS (…)` give a row to everybody. */
export const alwaysThere = (text: string): boolean => {
  let bare = text;
  for (let before = ''; before !== bare;) { before = bare; bare = bare.replace(/\(\s*(?:SELECT|WITH)\b[^()]*(?:\([^()]*\)[^()]*)*\)/gi, '{}'); }
  const list = /^\s*SELECT\b([\s\S]*?)(?:\bFROM\b|$)/i.exec(bare);
  if (!list) return false;
  if (!/\bFROM\b/i.test(bare)) return !/\bWHERE\b/i.test(bare);
  return /\b(?:COUNT|SUM|TOTAL|AVG|MIN|MAX|GROUP_CONCAT)\s*\(/i.test(list[1]!) && !/\bOVER\b/i.test(list[1]!) && !/\bGROUP\s+BY\b/i.test(bare);
};
/** The columns that find the row an insert would change, and the condition on that row. */
const upsertOf = (text: string): NonNullable<SqlFactOf['upsert']> => {
  const found = /\bON\s+CONFLICT\s*(?:\(([^)]*)\))?[\s\S]*?\bDO\s+UPDATE\b([\s\S]*)$/i.exec(text);
  return { key: found?.[1]?.split(',').map((one) => one.trim().toLowerCase()) ?? null, where: /\bWHERE\b([\s\S]*?)(?:\bRETURNING\b|$)/i.exec(found?.[2] ?? '')?.[1]?.trim() ?? '' };
};

/** A named inner function is a symbol of its own, so its body is not read as part of the one around it. */
const apart = (node: ts.Node, root: ts.Node): boolean => node !== root && (ts.isFunctionDeclaration(node) || ts.isClassLike(node)
  || (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && isFunction(strip(node.initializer))));
/** This function, and a function it returns, as in `const write = (run) => async (c) => {…}`: calling the one leads to the other. */
function ownOf(root: ts.Node): Set<ts.Node> {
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
  return own;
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
const numeric = (node: ts.Expression): number | null => { const value = strip(node); return ts.isNumericLiteral(value) ? Number(value.text) : null; };
/** The constant stands inside a longer text, which is read as a whole. */
const within = (node: ts.Node): boolean => ts.isTemplateSpan(node.parent) || joined(node.parent);
const joined = (node: ts.Node): boolean => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
/** The text of a literal, a template or a `+` chain, with `\u0001` where a value goes in. */
function textOf(node: ts.Node, known: ReadonlyMap<string, ts.Expression> = NONE, depth = 3, local?: (name: ts.Identifier) => ts.Expression | null): string {
  const inner = (part: ts.Node): string => textOf(part, known, depth, local);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((part) => inner(part.expression) + part.literal.text).join('');
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return inner(node.left) + inner(node.right);
  if (ts.isParenthesizedExpression(node)) return inner(node.expression);
  // `${SELECT_ROW} WHERE uid = ?`: the text constant stands there as it is written.
  const kept = ts.isIdentifier(node) && depth > 0 ? local?.(node) ?? known.get(node.text) : undefined;
  return kept ? textOf(strip(kept), known, depth - 1, local) : '\u0001';
}
const NONE: ReadonlyMap<string, ts.Expression> = new Map();
