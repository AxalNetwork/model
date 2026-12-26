/**
 * What one function's own text says about refusing, writing and calling out.
 *
 * Read from the syntax tree of one file. Nothing is inferred from a name alone:
 * a refusal needs an HTTP error status or an `ok: false` result in the source,
 * and a decision needs a condition that returns or throws it.
 */
import ts from 'typescript';
import { sqlClauses, type SqlClause } from '../../graph/index.ts';

/** `startByte-endByte` of a call, the key that joins the tree with the graph's `calls` edges. */
export type CallKey = string;
export interface Place { startLine: number; endLine: number; startByte: number; endByte: number }

export interface RefusalFact {
  /** Null when the status is computed, or is chosen by the function that `via` names. */
  status: number | null;
  code: string | null;
  /** The test that leads here, as written and shortened. Null when nothing guards it. */
  condition: string | null;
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
  /** Start of the `return` that gives it, or null when it is thrown. */
  returnedAt: number | null;
  place: Place;
}
export interface CallFact { key: CallKey; text: string; conditional: boolean; /** Inside a `try` whose `catch` answers or swallows. */ caught: boolean; /** Nobody waits for the result, so a rejected promise refuses nothing. */ floating: boolean; /** The caller returns this result, or a value read from it. */ returned: boolean; place: Place }
export interface ExitFact { condition: string; /** 200 to 399 when the source shows it. */ status: number | null; /** It hands the request on, as `return next()` does. */ passes: boolean; /** The refusal at the same place, which another function may write. */ at: number; /** Only one of several answers. */ mixed: boolean; place: Place }
export interface SqlFactOf extends SqlClause { place: Place }
export interface FunctionFacts {
  place: Place;
  /** The source text, for a digest. */
  text: string;
  /** Its errors arrive as a rejected promise. */
  async: boolean;
  /** Names used here that the top of the file binds to a value which is not a function. */
  constants: string[];
  /** Loops and callbacks: code that can run more than once. */
  loops: Place[];
  refusals: RefusalFact[];
  calls: CallFact[];
  sql: SqlFactOf[];
  /** Hosts this function sends a request to; null for a computed address. */
  external: { host: string | null; place: Place }[];
  /** `.role` tests: the literals compared with. */
  roles: { literals: string[]; place: Place }[];
  /** Who is asking, tested against a record or a setting. `held` names the constant that keeps the result. */
  marks: { name: 'person' | 'sponsor' | 'support-session' | 'feature-flag'; text: string; held: string | null; place: Place }[];
  /** Answers whose status is not a number in the source. */
  computed: Place[];
  /** Calls that decide what this function returns: in a returned value, or in the test before it. */
  gates: CallKey[];
  /** Calls through a value whose function is not known. */
  dynamic: number;
  /** Returns inside a test that write no refusal themselves, so what comes after them does not run. */
  exits: ExitFact[];
}

const SHORT = 200;
const squeeze = (text: string): string => { const one = text.replace(/\s+/g, ' ').trim(); return one.length > SHORT ? `${one.slice(0, SHORT - 1)}…` : one; };
const isFunction = (node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(node) || ts.isFunctionExpression(node);
const CODE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/** Roles of chat messages. They say nothing about a person. */
const CHAT = new Set(['system', 'assistant', 'user', 'tool', 'developer']);
const ASKER = /(?:^|\.)(?:user|me|viewer|actor|caller|member)\??\.(?:id|uid|user_id)$|^(?:userId|viewerId|actorId|callerId|meId)$/;
/** Whose role counts: the person who asks, or their membership. The role of an agent or a message is not a permission. */
const PERSON_OBJECT = /(?:^|[.'"_]|\b)(?:user|me|viewer|actor|caller|member|membership|requester|principal)(?:['"]\))?[?!]*$/i;
const HOLDER = /(?:user|owner|founder|reviewer|sender|member|author|creator)_?(?:id|uid)$|^created_?by$/i;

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
          out.push(...node.arguments.map((argument) => (ts.isParenthesizedExpression(argument) ? argument.expression : argument)).filter(isFunction));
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
    const roots = this.find(startByte, endByte);
    if (!roots.length) return null;
    const out: FunctionFacts = { place: this.place(roots[0]!), text: roots.map((root) => root.getText(this.source)).join('\n'), async: roots.some((root) => ts.canHaveModifiers(functionOf(root)) && (ts.getModifiers(functionOf(root) as ts.HasModifiers) ?? []).some((item) => item.kind === ts.SyntaxKind.AsyncKeyword)), constants: this.used(roots), loops: [], refusals: [], calls: [], sql: [], external: [], roles: [], marks: [], computed: [], gates: [], dynamic: 0, exits: [] };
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
    const collect = (node: ts.Node): void => {
      if (separate(node)) return;
      if (ts.isVariableDeclaration(node) && node.initializer) bind(node.name, callsIn(node.initializer));
      else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) bind(node.left, callsIn(node.right));
      ts.forEachChild(node, collect);
    };
    collect(root);

    /** The nearest tests that lead to `node`, innermost last. */
    const leading = (node: ts.Node): { text: string; full: string; keys: Origin; direct: Set<CallKey> } | null => {
      const parts: string[] = [];
      const direct = new Set<CallKey>();
      const written = (inner: ts.Node): void => { if (ts.isCallExpression(inner)) { direct.add(this.key(inner)); return; } ts.forEachChild(inner, written); };
      const keys: Origin = { keys: new Set(), inputs: new Set() };
      let current = node;
      while (current !== root && current.parent) {
        const parent: ts.Node = current.parent;
        if (isFunction(parent) && parent !== root) break;
        const add = (test: ts.Expression, negated: boolean): void => { parts.unshift(negated ? `not (${test.getText(source)})` : test.getText(source)); merge(keys, callsIn(test)); written(test); };
        if (ts.isIfStatement(parent) && current !== parent.expression) add(parent.expression, current === parent.elseStatement);
        else if (ts.isConditionalExpression(parent) && current !== parent.condition) add(parent.condition, current === parent.whenFalse);
        else if (ts.isBinaryExpression(parent) && current === parent.right && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind)) add(parent.left, parent.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken);
        else if (ts.isCatchClause(parent)) { parts.unshift('an error was thrown'); }
        else if (ts.isCaseClause(parent) && current !== parent.expression) add(parent.expression, false);
        current = parent;
      }
      return parts.length ? { text: squeeze(parts.join(' && ')), full: parts.join(' && '), keys, direct } : null;
    };
    const wrapped = (node: ts.Node): { conditional: boolean; caught: boolean; returned: boolean; floating: boolean } => {
      let conditional = false;
      let floating = false;
      let waited = false;
      let caught = false;
      let returned = false;
      let current = node;
      while (current !== root && current.parent) {
        const parent: ts.Node = current.parent;
        if (ts.isAwaitExpression(parent)) waited = true;
        if (!waited && (ts.isExpressionStatement(parent) || ts.isVoidExpression(parent) || (ts.isCallExpression(parent) && current !== parent.expression && /(?:^|\.)waitUntil$/.test(parent.expression.getText(source))))) floating = true;
        if (ts.isStatement(parent) || (isFunction(parent) && parent !== root)) waited = true;
        if ((ts.isIfStatement(parent) && current !== parent.expression) || (ts.isConditionalExpression(parent) && current !== parent.condition) || ts.isCatchClause(parent) || ts.isIterationStatement(parent, false) || (isFunction(parent) && parent !== root)
          || (ts.isBinaryExpression(parent) && current === parent.right && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind))) conditional = true;
        if (ts.isTryStatement(parent) && current === parent.tryBlock && parent.catchClause) caught = true;
        if (ts.isPropertyAccessExpression(parent) && parent.name.text === 'catch' && ts.isCallExpression(parent.parent)) caught = true;
        if (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent === root && current === parent.body)) returned = true;
        current = parent;
      }
      return { conditional, caught, returned, floating };
    };

    /** A status and code written in this expression, or null when it is not a refusal. */
    const refusalIn = (node: ts.Node, depth = 0): { status: number | null; code: string | null } | null => {
      const value = ts.isExpression(node) ? strip(node) : node;
      if (depth > 3) return null;
      if (ts.isCallExpression(value) || ts.isNewExpression(value)) {
        const args = value.arguments ?? ts.factory.createNodeArray<ts.Expression>();
        const status = args.map((argument) => numeric(argument) ?? (ts.isObjectLiteralExpression(argument) ? property(argument, 'status') : null)).find((found) => found !== null && found >= 400 && found <= 599) ?? null;
        if (status === null) return null;
        return { status, code: args.map((argument) => (ts.isObjectLiteralExpression(argument) ? named(argument) : ts.isStringLiteralLike(argument) && CODE.test(argument.text) ? argument.text : null)).find((found) => found !== null) ?? null };
      }
      if (ts.isObjectLiteralExpression(value)) {
        const status = property(value, 'status');
        if (status !== null && status >= 400 && status <= 599) return { status, code: named(value) };
        if (value.properties.some((item) => ts.isPropertyAssignment(item) && item.name.getText(source) === 'ok' && item.initializer.kind === ts.SyntaxKind.FalseKeyword)) return { status: null, code: named(value) };
        for (const item of value.properties) if (ts.isPropertyAssignment(item)) { const inner = refusalIn(item.initializer, depth + 1); if (inner) return inner; }
      }
      return null;
    };
    const property = (object: ts.ObjectLiteralExpression, name: string): number | null => { const item = object.properties.find((entry) => ts.isPropertyAssignment(entry) && entry.name.getText(source) === name); return item && ts.isPropertyAssignment(item) ? numeric(item.initializer) : null; };
    const named = (object: ts.ObjectLiteralExpression): string | null => {
      for (const name of ['code', 'error', 'detail', 'reason', 'refusal']) for (const item of object.properties) {
        if (ts.isPropertyAssignment(item) && item.name.getText(source) === name && ts.isStringLiteralLike(item.initializer) && CODE.test(item.initializer.text)) return item.initializer.text;
      }
      return null;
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
        const base = { condition: test?.text ?? null, decidedBy: [...(test?.keys.keys ?? [])].sort(), direct: [...(test?.direct ?? [])].sort(), inputs: [...(test?.keys.inputs ?? [])].sort(), codes: {}, message: null, thrown, returnedAt: thrown ? null : this.place(expression.parent).startByte, place: this.place(value) };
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
    const mine = (node: ts.Node): boolean => { let current = node.parent; while (current && !ts.isFunctionLike(current)) current = current.parent; return current === functionOf(root); };
    const visit = (node: ts.Node): void => {
      if (separate(node)) return;
      if (ts.isIterationStatement(node, false) || (isFunction(node) && node !== root && ts.isCallExpression(node.parent) && node.parent.arguments.includes(node as ts.Expression))) out.loops.push(this.place(node));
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
          out.exits.push({ condition: test.text, status, passes: name === 'next', at: this.place(node).startByte, mixed: ends > 1, place: this.place(node) });
        }
      }
      else if (ts.isThrowStatement(node)) refuse(node.expression, true);
      else if (node === root && ts.isArrowFunction(node) && !ts.isBlock(node.body)) { refuse(node.body, false); out.gates.push(...callsIn(node.body).keys); }
      else if (node === root && ts.isVariableDeclaration(node) && node.initializer) { const fn = strip(node.initializer); if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) { refuse(fn.body, false); out.gates.push(...callsIn(fn.body).keys); } }

      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const callee = node.expression;
        out.calls.push({ key: this.key(node), text: squeeze(callee.getText(source)).slice(0, 80), ...wrapped(node), place: this.place(node) });
        const first = node.arguments?.[0];
        if (ts.isIdentifier(callee) && callee.text === 'fetch' && first) {
          const text = ts.isStringLiteralLike(first) ? first.text : ts.isTemplateExpression(first) ? first.head.text : '';
          out.external.push({ host: /^https?:\/\/([^/?#$]+)(?:[/?#]|$)/.exec(text)?.[1] ?? null, place: this.place(node) });
        }
      }
      if (ts.isPropertyAccessExpression(node)) {
        const name = node.name.text;
        if (name === 'role' && PERSON_OBJECT.test(strip(node.expression).getText(source))) { const literals = compared(node).filter((text) => !CHAT.has(text)); if (literals.length) out.roles.push({ literals, place: this.place(node) }); }
        else if (/^support_?session$/i.test(name)) out.marks.push({ name: 'support-session', text: name, held: held(node), place: this.place(node) });
        else if (/^[A-Z][A-Z0-9_]+$/.test(name) && /(?:^|\.)env\)?$/.test(node.expression.getText(source)) && ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind >= ts.SyntaxKind.EqualsEqualsToken && node.parent.operatorToken.kind <= ts.SyntaxKind.ExclamationEqualsEqualsToken) out.marks.push({ name: 'feature-flag', text: name, held: held(node), place: this.place(node) });
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.EqualsEqualsToken && node.operatorToken.kind <= ts.SyntaxKind.ExclamationEqualsEqualsToken) {
        for (const [one, other] of [[node.left, node.right], [node.right, node.left]] as const) {
          const field = strip(one);
          if (!ASKER.test(strip(other).getText(source)) || !ts.isPropertyAccessExpression(field) || !(HOLDER.test(field.name.text) || /sponsor/i.test(field.name.text))) continue;
          out.marks.push({ name: /sponsor/i.test(field.name.text) ? 'sponsor' : 'person', text: squeeze(node.getText(source)), held: held(node), place: this.place(node) });
          break;
        }
      }
      if (ts.isReturnStatement(node) && node.expression) { const call = strip(node.expression); const status = ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && /^(?:json|text|body|html)$/.test(call.expression.name.text) && strip(call.expression.expression).getText(source) === 'c' ? call.arguments[1] : undefined; if (status && numeric(status) === null && !ts.isObjectLiteralExpression(strip(status))) out.computed.push(this.place(call)); }
      // A statement kept in a constant of the same file runs where the constant is used.
      if (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) { const kept = this.constants().get(node.text); if (kept) for (const clause of sqlClauses(textOf(kept))) out.sql.push({ ...clause, place: this.place(kept) }); }
      if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || joined(node)) && !(node.parent && joined(node.parent))) {
        for (const clause of sqlClauses(textOf(node))) out.sql.push({ ...clause, place: this.place(node) });
      }
      ts.forEachChild(node, visit);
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
      const parent = current.parent as ts.Node | undefined;
      if (parent && ts.isBinaryExpression(parent)) { const other = strip(parent.left === current ? parent.right : parent.left); return ts.isStringLiteralLike(other) ? [other.text] : []; }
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
const numeric = (node: ts.Expression): number | null => { const value = strip(node); return ts.isNumericLiteral(value) ? Number(value.text) : null; };
const joined = (node: ts.Node): boolean => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
/** The text of a literal, a template or a `+` chain, with `\u0001` where a value goes in. */
function textOf(node: ts.Node): string {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((part) => `\u0001${part.literal.text}`).join('');
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return textOf(node.left) + textOf(node.right);
  if (ts.isParenthesizedExpression(node)) return textOf(node.expression);
  return '\u0001';
}
