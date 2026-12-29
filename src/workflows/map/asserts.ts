/**
 * What a test file shows about one request (#216): which test case sends it, and which status and code that case
 * compares with the answer. It reads the text only. A test that is found here was not run, and may be failing.
 */
import ts from 'typescript';

export interface Asserted {
  /** Name of the test case. Null for code outside every case. */
  name: string | null;
  /** `skip` or `todo` stands on the case, so nothing runs it. */
  skipped: boolean;
  /** Null when the method is not written where it can be read. */
  method: string | null;
  /** The path as sent, with `\u0001` for each part that is put in. */
  path: string;
  /** Statuses that the case compares with this answer. */
  statuses: number[];
  /** Texts that it compares with something in this answer, such as a refusal code. */
  texts: string[];
  /** The request, and the first comparison of its answer. */
  sent: { startByte: number; endByte: number; startLine: number; endLine: number };
  compared: { startByte: number; endByte: number; startLine: number; endLine: number } | null;
}

const HOLE = '\u0001';
const METHOD = /^(?:GET|POST|PUT|PATCH|DELETE)$/;
const VERB: Record<string, string> = { get: 'GET', post: 'POST', put: 'PUT', patch: 'PATCH', delete: 'DELETE', del: 'DELETE' };
const EQUAL = new Set(['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual', 'match', 'partialDeepStrictEqual']);
const MATCHER = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toMatch', 'toMatchObject', 'toContain']);
/** Helpers inside helpers that are read. */
const DEPTH = 4;
const NAMES = 2_000;

type Fn = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration;
interface Sent { method: string | null; path: string }
/** What a name holds of an answer: the whole of it, or its status. */
interface Held { call: ts.CallExpression; part: 'answer' | 'status' | 'other' }

const strip = (node: ts.Expression): ts.Expression => { let now = node; while (ts.isParenthesizedExpression(now) || ts.isAwaitExpression(now) || ts.isAsExpression(now) || ts.isNonNullExpression(now) || ts.isTypeAssertionExpression(now) || ts.isSatisfiesExpression(now)) now = now.expression; return now; };
const asFunction = (node: ts.Node | undefined): Fn | null => (node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) ? node : null);

export function assertedRequests(text: string, tsx = false): Asserted[] {
  const source = ts.createSourceFile(tsx ? 'x.tsx' : 'x.ts', text, ts.ScriptTarget.Latest, true, tsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  /** Names of the whole file that are given one value, once. A name with several is not read. */
  const constants = new Map<string, ts.Expression | Fn | null>();
  const each = (node: ts.Node, visit: (node: ts.Node) => void): void => { visit(node); ts.forEachChild(node, (child) => each(child, visit)); };
  const note = (name: string, value: ts.Expression | Fn | null): void => { constants.set(name, constants.has(name) ? null : value); };
  each(source, (node) => {
    if (constants.size > NAMES) return;
    if (ts.isFunctionDeclaration(node) && node.name) note(node.name.text, node);
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) note(node.name.text, node.initializer && (node.parent.flags & ts.NodeFlags.Const) ? strip(node.initializer) : null);
    else if (ts.isParameter(node) && ts.isIdentifier(node.name)) note(node.name.text, null);
  });

  /** `given` holds the texts that a caller hands to the parameters of a helper. */
  type Given = ReadonlyMap<string, string | null>;
  const NONE: Given = new Map();
  const written = (value: ts.Expression, given: Given = NONE, depth = DEPTH): string | null => {
    const node = strip(value);
    if (depth < 0) return null;
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((span) => (written(span.expression, given, depth - 1) ?? HOLE) + span.literal.text).join('');
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) { const left = written(node.left, given, depth - 1); return left === null ? null : left + (written(node.right, given, depth - 1) ?? HOLE); }
    if (ts.isNumericLiteral(node)) return node.text;
    if (ts.isIdentifier(node) && given.has(node.text)) return given.get(node.text)!;
    if (ts.isIdentifier(node)) { const held = constants.get(node.text); return held && !asFunction(held) ? written(held as ts.Expression, given, depth - 1) : null; }
    return null;
  };
  const pathIn = (node: ts.Expression, given: Given = NONE): string | null => {
    const at = strip(node);
    if (ts.isNewExpression(at) && at.arguments?.[0] && ts.isIdentifier(at.expression) && /^(?:Request|URL)$/.test(at.expression.text)) return pathIn(at.arguments[0], given);
    const found = written(at, given)?.replace(/^https?:\/\/[^/]+/, '').replace(/[?#].*$/s, '');
    return found && /^\/[^\s<>]*$/.test(found) && found.length > 1 ? found : null;
  };
  const property = (node: ts.ObjectLiteralExpression, name: string): ts.Expression | null | undefined => {
    for (const item of node.properties) {
      if (ts.isPropertyAssignment(item) && item.name.getText(source).replace(/['"]/g, '') === name) return item.initializer;
      if (ts.isShorthandPropertyAssignment(item) && item.name.text === name) return item.name;
      if (ts.isSpreadAssignment(item)) return null;
    }
    return undefined;
  };
  /** The function that a call runs, when it is written in this file. */
  const local = (call: ts.CallExpression): Fn | null => { const on = strip(call.expression); return ts.isIdentifier(on) ? asFunction(constants.get(on.text) ?? undefined) : null; };

  /** The texts of the arguments, by the names that the helper gives them. A default holds when the caller leaves it out. */
  const handed = (helper: Fn, call: ts.CallExpression, given: Given): Given => new Map(helper.parameters.flatMap((one, i): [string, string | null][] => {
    if (!ts.isIdentifier(one.name) || one.dotDotDotToken) return [];
    const value = call.arguments[i] ?? one.initializer;
    return [[one.name.text, value ? written(value, call.arguments[i] ? given : NONE) : null]];
  }));
  const methodOf = (call: ts.CallExpression, given: Given = NONE): string | null => {
    const args = call.arguments.map(strip);
    const said = args.map((arg) => written(arg, given)).find((one) => one !== null && METHOD.test(one.toUpperCase()));
    if (said) return said.toUpperCase();
    const inits = args.flatMap((arg) => (ts.isNewExpression(arg) ? [...(arg.arguments ?? [])].map(strip) : [arg])).flatMap((arg) => (ts.isConditionalExpression(arg) ? [strip(arg.whenTrue), strip(arg.whenFalse)] : [arg])).filter(ts.isObjectLiteralExpression);
    for (const init of inits) { const value = property(init, 'method'); if (value === null) return null; if (value) { const one = written(value, given)?.toUpperCase() ?? null; return one && METHOD.test(one) ? one : null; } }
    const on = strip(call.expression);
    const name = ts.isPropertyAccessExpression(on) ? on.name.text : ts.isIdentifier(on) ? on.text : '';
    if (Object.hasOwn(VERB, name)) return VERB[name]!;
    return !local(call) && /^(?:request|fetch)$/.test(name) && args.length > 0 && (args.length < 2 || inits.length > 0 || (args[1]!.kind === ts.SyntaxKind.Identifier && args[1]!.getText(source) === 'undefined')) ? 'GET' : null;
  };
  /** The calls whose answer a function hands back, itself or inside an object that it makes. */
  const answersOf = (fn: Fn): ts.Expression[] => {
    const out: ts.Expression[] = [];
    if (!fn.body) return out;
    const from = (given: ts.Expression): void => {
      const node = strip(given);
      if (ts.isIdentifier(node)) { let held: ts.Expression | null = null; each(fn.body!, (one) => { if (ts.isVariableDeclaration(one) && ts.isIdentifier(one.name) && one.name.text === node.text && one.initializer) held = one.initializer; }); if (held && ts.isCallExpression(strip(held))) from(held); return; }
      if (ts.isCallExpression(node)) {
        // `guarded(() => app.request(path))` answers what the inner call answers.
        const inner = !local(node) && node.arguments.length ? asFunction(strip(node.arguments[0]!)) : null;
        if (inner) through(inner); else out.push(node);
        return;
      }
      if (ts.isObjectLiteralExpression(node)) { const status = property(node, 'status'); if (status) from(status); return; }
      if (ts.isPropertyAccessExpression(node)) from(node.expression);
    };
    const through = (inner: Fn): void => { out.push(...answersOf(inner)); };
    if (!ts.isBlock(fn.body)) { from(fn.body); return out; }
    const walk = (node: ts.Node): void => { if (asFunction(node)) return; if (ts.isReturnStatement(node) && node.expression) from(node.expression); ts.forEachChild(node, walk); };
    walk(fn.body);
    return out;
  };
  const sentBy = (call: ts.CallExpression, given: Given = NONE, depth = DEPTH): Sent | null => {
    const helper = depth > 0 ? local(call) : null;
    const method = methodOf(call, given);
    if (helper) {
      // `const decide = (id) => call('POST', `/reviews/${id}/decision`)`. Two requests in one helper are not told apart.
      const names = handed(helper, call, given);
      const inner = answersOf(helper).flatMap((node) => (ts.isCallExpression(node) ? [sentBy(node, names, depth - 1)] : []));
      if (inner.length === 1 && inner[0]) return { path: inner[0].path, method: method ?? inner[0].method };
    }
    for (const arg of call.arguments.slice(0, 5)) { const path = pathIn(arg, given); if (path) return { path, method }; }
    return null;
  };

  const at = (node: ts.Node): Asserted['sent'] => { const start = node.getStart(source), end = node.getEnd(); return { startByte: Buffer.byteLength(text.slice(0, start)), endByte: Buffer.byteLength(text.slice(0, end)), startLine: source.getLineAndCharacterOfPosition(start).line + 1, endLine: source.getLineAndCharacterOfPosition(end).line + 1 }; };
  const out: Asserted[] = [];

  const readCase = (name: string | null, skipped: boolean, body: ts.Node): void => {
    const found = new Map<ts.CallExpression, Asserted>();
    /** Every value that a name is given, in the order of the text. The last one before a comparison counts. */
    const names = new Map<string, { from: number; held: Held | null }[]>();
    const hold = (name: string, node: ts.Node, held: Held | null): void => { const list = names.get(name) ?? []; if (!names.has(name)) names.set(name, list); list.push({ from: node.getEnd(), held }); };
    const heldBy = (given: ts.Expression): Held | null => {
      const node = strip(given);
      if (ts.isCallExpression(node)) {
        if (found.has(node)) return { call: node, part: 'answer' };
        // `await answer.json()`
        const on = strip(node.expression);
        const base = ts.isPropertyAccessExpression(on) ? heldBy(on.expression) : null;
        return base ? { ...base, part: 'other' } : null;
      }
      if (ts.isIdentifier(node)) return (names.get(node.text) ?? []).filter((one) => one.from <= node.getStart(source)).at(-1)?.held ?? null;
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) { const base = heldBy(node.expression); return base && { ...base, part: ts.isPropertyAccessExpression(node) && node.name.text === 'status' && base.part === 'answer' ? 'status' : 'other' }; }
      return null;
    };
    const take = (target: ts.BindingName | ts.Expression, value: ts.Expression, node: ts.Node): void => {
      const from = strip(value);
      if (ts.isIdentifier(target)) return hold(target.text, node, heldBy(from));
      if (ts.isObjectBindingPattern(target)) { const base = heldBy(from); for (const item of target.elements) if (ts.isIdentifier(item.name)) { const field = (item.propertyName ?? item.name).getText(source); hold(item.name.text, node, base && { ...base, part: field === 'status' && base.part === 'answer' ? 'status' : 'other' }); } return; }
      if (ts.isArrayBindingPattern(target) && ts.isCallExpression(from) && /^Promise\.all$/.test(from.expression.getText(source)) && from.arguments[0]) {
        const list = strip(from.arguments[0]);
        if (ts.isArrayLiteralExpression(list)) target.elements.forEach((item, i) => { if (ts.isBindingElement(item) && ts.isIdentifier(item.name)) hold(item.name.text, node, list.elements[i] ? heldBy(list.elements[i]!) : null); });
      }
    };
    const compare = (left: ts.Expression, right: ts.Expression, node: ts.Node): void => {
      const a = strip(left), b = strip(right);
      if (ts.isArrayLiteralExpression(a) && ts.isArrayLiteralExpression(b)) { if (a.elements.length === b.elements.length) a.elements.forEach((item, i) => compare(item, b.elements[i]!, node)); return; }
      const held = heldBy(a);
      if (!held) { if (ts.isObjectLiteralExpression(a) && ts.isObjectLiteralExpression(b)) for (const item of a.properties) if (ts.isPropertyAssignment(item)) { const other = property(b, item.name.getText(source)); if (other) compare(item.initializer, other, node); } return; }
      const into = found.get(held.call)!;
      into.compared ??= at(node);
      const status = (value: number): void => { if (value >= 200 && value < 600) { if (!into.statuses.includes(value)) into.statuses.push(value); } };
      // A helper that gives the status itself is compared with a number as it is.
      if (ts.isNumericLiteral(b)) { if (held.part !== 'other') status(Number(b.text)); return; }
      each(b, (one) => { if (ts.isStringLiteralLike(one) && !ts.isPropertyAssignment(one.parent)) into.texts.push(one.text); else if (ts.isStringLiteralLike(one) && (one.parent as ts.PropertyAssignment).initializer === one) into.texts.push(one.text); else if (ts.isRegularExpressionLiteral(one)) into.texts.push(one.text); });
      if (ts.isObjectLiteralExpression(b) && held.part === 'answer') { const said = property(b, 'status'); if (said && ts.isNumericLiteral(strip(said))) status(Number((strip(said) as ts.NumericLiteral).text)); }
    };
    // First the requests, then names and comparisons in the order of the text.
    each(body, (node) => { if (ts.isCallExpression(node)) { const sent = sentBy(node); if (sent) found.set(node, { name, skipped, method: sent.method, path: sent.path, statuses: [], texts: [], sent: at(node), compared: null }); } });
    if (!found.size) return;
    // The inner call of `(await call('/x')).json()` is the request. A call that only passes it on is not another one.
    each(body, (node) => {
      if (ts.isVariableDeclaration(node) && node.initializer) take(node.name, node.initializer, node);
      else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) take(node.left, node.right, node);
      else if (ts.isCallExpression(node)) {
        const on = strip(node.expression);
        if (ts.isPropertyAccessExpression(on)) {
          const inner = strip(on.expression);
          if (EQUAL.has(on.name.text) && /^(?:assert|t\.assert)\b/.test(on.expression.getText(source)) && node.arguments.length >= 2) compare(node.arguments[0]!, node.arguments[1]!, node);
          else if (MATCHER.has(on.name.text) && ts.isCallExpression(inner) && /^expect\b/.test(inner.expression.getText(source)) && inner.arguments[0] && node.arguments[0]) compare(inner.arguments[0], node.arguments[0], node);
        }
      }
    });
    out.push(...found.values());
  };

  const cases: ts.Node[] = [];
  const walk = (node: ts.Node, skipped: boolean): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source);
      const kind = /^(?:test|it|describe|suite)(?:\.(skip|todo|only))?$/.exec(callee);
      const fn = kind ? node.arguments.map((one) => asFunction(strip(one))).find((one) => one !== null) : null;
      if (kind && fn) {
        const options = node.arguments.map(strip).find(ts.isObjectLiteralExpression);
        const set = options && (property(options, 'skip') ?? property(options, 'todo'));
        const off = skipped || kind[1] === 'skip' || kind[1] === 'todo' || (set !== undefined && set !== null && strip(set).kind !== ts.SyntaxKind.FalseKeyword);
        if (/^(?:describe|suite)/.test(callee)) { walk(fn.body!, off); return; }
        cases.push(fn);
        readCase(written(node.arguments[0]!)?.replaceAll(HOLE, '…') ?? null, off, fn.body!);
        return;
      }
    }
    ts.forEachChild(node, (child) => walk(child, skipped));
  };
  walk(source, false);
  return out;
}

/** Files that a test imports, by the names it gives them: `import deals, { x } from '../src/routes/deals.ts'` and `(await import('…')).default`. */
function imported(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [, names, path] of text.matchAll(/import\s+([\w\s{},*]+?)\s+from\s+['"]([^'"\n]+)['"]/g)) for (const name of names!.replace(/\b\w+\s+as\s+/g, '').match(/\w+/g) ?? []) out.set(name, path!);
  for (const [, names, path] of text.matchAll(/(?:const|let)\s+([\w\s{},:]+?)\s*=\s*\(?\s*await\s+import\(\s*['"]([^'"\n]+)['"]/g)) for (const name of names!.replace(/\b\w+\s*:\s*/g, '').match(/\w+/g) ?? []) out.set(name, path!);
  return out;
}
const stem = (path: string): string => path.replace(/^.*\//, '').replace(/\.\w+$/, '');

/** Prefixes under which a test mounts the router of `file` itself: `new Hono().route('/reviews', reviews)`. */
export function mountsIn(text: string, file: string): string[] {
  const names = imported(text);
  return [...new Set([...text.matchAll(/\.route\(\s*(['"`])(\/[^'"`\s$]*)\1\s*,\s*(\w+)/g)].flatMap((one) => (stem(names.get(one[3]!) ?? '') === stem(file) ? [one[2]!.replace(/\/$/, '')] : [])))].filter(Boolean).slice(0, 40);
}
/** Whether a test takes routers from several files, so that a path alone does not say whose it is. */
export const severalRouters = (text: string): boolean => new Set([...imported(text).values()].filter((path) => /\/routes\//.test(path))).size > 1;

/**
 * Whether a path that a test sends is the path of a route. A part that the test puts in fits a parameter only, never
 * a fixed word, because nobody can say which word it was.
 */
export function samePath(sent: string, route: string): boolean {
  const a = sent.replace(/\/$/, '').split('/'), b = route.replace(/\/$/, '').split('/');
  return a.length === b.length && b.every((part, i) => (part.startsWith(':') ? a[i] !== '' : a[i] === part));
}
