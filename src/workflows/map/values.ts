/**
 * Where the values of one function come from (#216).
 *
 * `valuesIn` reads the names of one function, each in its own scope, and follows an expression to the places that first
 * gave it: a parameter, a call, the request, a row. It joins nothing across functions; `origin.ts` does that. What it
 * cannot follow becomes `unknown` with the kind of reason, the expression and its place. `docs/workflows/VALUES.md`
 * lists what is followed and what is not.
 */
import ts from 'typescript';
import { sqlClauses } from '../../graph/index.ts';

/** `startByte-endByte` of a call, the key that joins the tree with the graph's `calls` edges. */
export type CallKey = string;
export interface Place { startLine: number; endLine: number; startByte: number; endByte: number }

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
  /** Written out here with all its fields. */
  | { from: 'object'; fields: Record<string, Root> }
  /** `{ ...a, b }`: each layer covers the ones before it. */
  | { from: 'layers'; of: Root[] }
  /** A list, a `Set` or the pairs of a `Map`. `many` stands for any number of values like it. */
  | { from: 'list'; items: ListItem[] }
  /** Worked out from other values: a text with values in it, a sum, a hash. It is none of them. */
  | { from: 'derived'; of: Root[] }
  /** A name of the function around this one, which starts at `at`. `of` is read as part of that function. */
  | { from: 'outer'; at: number; of: Root }
  | { from: 'either'; of: Root[] }
  | Unread;
export interface ListItem { root: Root; many?: true }
/** Why a value was not followed, as one of a few kinds. `docs/workflows/VALUES.md` says what each one is. */
export const UNREAD_KINDS = ['call', 'caller', 'framework', 'object', 'branch', 'statement', 'syntax', 'name', 'identity', 'limit', 'source'] as const;
export type UnreadKind = (typeof UNREAD_KINDS)[number];
/** `at` is the expression that was not followed, in the file of the function that holds it. `syntax` is its kind in the tree. `absent`: the object is read whole and has no such field, so the value is nothing where another way gives one. */
export interface Unread { from: 'unknown'; why: string; kind: UnreadKind; at?: Place; syntax?: string; absent?: true }

/** Most ways that one name can have, and the most text of one answer. Beyond it the value is unknown. */
const WAYS = 12;
const SIZE = 8_000;
const DEPTH = 16;

export const isFunction = (node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(node) || ts.isFunctionExpression(node);
/** The function a symbol names, also when it is held in a constant. */
export function functionOf(root: ts.Node): ts.Node {
  if (!ts.isVariableDeclaration(root) || !root.initializer) return root;
  const value = strip(root.initializer);
  return isFunction(value) ? value : root;
}
export function strip(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current) || ts.isSatisfiesExpression(current) || ts.isAwaitExpression(current) || ts.isTypeAssertionExpression(current)) current = current.expression;
  return current;
}
/** The same value written another way. It keeps `a ?? b`, since the value can be either. */
function same(node: ts.Expression): ts.Expression {
  let current = strip(node);
  for (;;) {
    if (ts.isCallExpression(current) && ts.isIdentifier(current.expression) && /^(?:Number|String|parseInt|normali[sz]eEmail)$/.test(current.expression.text) && current.arguments[0]) current = strip(current.arguments[0]);
    else if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression) && /^(?:toLowerCase|toUpperCase|trim|toString|slice)$/.test(current.expression.name.text)) current = strip(current.expression.expression);
    else return current;
  }
}
const absent = (name: string): Unread => ({ from: 'unknown', kind: 'object', absent: true, why: `a field ${name} that the object does not show` });
/** An array index is not a field name: `row[0]` and `row.id` are different things. */
const INDEX = /^\d+$/;

export function readPath(root: Root, path: readonly string[]): Root {
  const [first, ...rest] = path;
  if (first === undefined) return root;
  switch (root.from) {
    // A body is one thing that the caller sends. Its fields are different values.
    case 'request': return { from: 'request', name: `${root.name}.${path.join('.')}` };
    case 'context': case 'param': case 'call': case 'sql': return { ...root, path: [...root.path, ...path] };
    case 'object': {
      // `TABLE[kind]`: any of its fields.
      if (first === '[]') { const all = Object.values(root.fields); return all.length ? either(all.map((one) => readPath(one, rest))) : { from: 'literal' }; }
      return Object.hasOwn(root.fields, first) ? readPath(root.fields[first]!, rest) : absent(first);
    }
    case 'layers': {
      if (first === '[]') return either(root.of.map((one) => readPath(one, path)));
      const found: Root[] = [];
      for (const layer of [...root.of].reverse()) {
        const ways = layer.from === 'either' ? layer.of : [layer];
        const values = ways.map((one) => readPath(one, path));
        found.push(...values.filter((one) => !isAbsent(one)));
        // Only a layer that surely has the field covers the ones before it.
        if (ways.every((one, i) => one.from === 'object' && !isAbsent(values[i]!))) return either(found);
      }
      return found.length ? either(found) : absent(first);
    }
    case 'list': {
      if (first === 'length' || first === 'size') return { from: 'literal' };
      const index = INDEX.test(first) ? Number(first) : null;
      if (first !== '[]' && index === null) return { from: 'unknown', kind: 'object', why: `${first} of a list` };
      const upTo = root.items.findIndex((item) => item.many);
      if (index !== null && (upTo < 0 || index < upTo)) return root.items[index] ? readPath(root.items[index]!.root, rest) : { from: 'literal' };
      return root.items.length ? either(root.items.map((item) => readPath(item.root, rest))) : { from: 'unknown', kind: 'object', absent: true, why: 'one of an empty list' };
    }
    case 'outer': return { ...root, of: readPath(root.of, path) };
    case 'either': return either(root.of.map((one) => readPath(one, path)));
    default: return root;
  }
}
const isAbsent = (root: Root): boolean => root.from === 'unknown' && root.absent === true;
export function either(list: Root[]): Root {
  const seen = new Map(list.flatMap((one) => (one.from === 'either' ? one.of : [one])).map((one) => [JSON.stringify(one), one]));
  // `row ?? null` is the row or nothing, and nothing selects no other row.
  const all = [...seen.values()];
  const told = all.filter((one) => one.from !== 'literal' && !isAbsent(one));
  return told.length === 1 ? told[0]! : told.length ? { from: 'either', of: told } : all.find((one) => one.from === 'literal') ?? all[0] ?? { from: 'unknown', kind: 'name', why: 'no value is given' };
}

type Given = { node: ts.Expression } | { index: number } | null;
/** One name in one scope. */
export interface Name {
  given: { value: Given; path: string[] }[];
  /** `list.push(x)`, `set.add(x)`, `map.set(k, v)`: what is added later. */
  added: ts.CallExpression[];
  /** `row.id = x`. Null for a key that is worked out. */
  written: { field: string | null; node: ts.Expression }[];
}
export interface Reading {
  root: ts.Node;
  source: ts.SourceFile;
  /** The functions that a call of this one leads to, outermost first. */
  own: ReadonlySet<ts.Node>;
  separate(node: ts.Node): boolean;
  key(node: ts.Node): CallKey;
  place(node: ts.Node): Place;
  byte(node: ts.Node): number;
  /** A value at the top of the file. */
  top(name: string): boolean;
  text(node: ts.Node): string;
  /** The reading of the function around this one. */
  around(): Values | null;
  /** The reading of a function of this file, by the name that a call uses. */
  named(node: ts.Identifier): Values | null;
}
export type Values = ReturnType<typeof valuesIn>;

const ASKER = /(?:^|\.)(?:user|me|viewer|actor|caller|member)[!?]*\.(?:id|uid|user_id|email|founder_id|partner_id|advisor_id|investor_id)$|^(?:userId|viewerId|actorId|callerId|meId)$/;
export const namesAsker = (text: string): boolean => ASKER.test(text);

/** The callback gets one of the values of the list first. */
const EACH = /^(?:map|forEach|filter|flatMap|some|every|find|findLast|findIndex|sort|toSorted)$/;
/** The same list, or some of it. */
const KEEPS = /^(?:filter|sort|toSorted|reverse|toReversed|values|finally)$/;
const ONE_OF = /^(?:find|findLast|at|pop|shift)$/;
/** What they answer is a yes, a no or a count, which names no record. */
const SAYS = /^(?:includes|startsWith|endsWith|has|some|every|test|indexOf|lastIndexOf|findIndex|localeCompare)$/;
/** A new text, number or date from the value and the arguments. */
const REWRITES = /^(?:replace|replaceAll|padStart|padEnd|substring|substr|split|join|normalize|charAt|charCodeAt|repeat|toFixed|toISOString|toJSON|getTime|valueOf|match|exec|encode|decode|to(?:Locale)\w*String|to(?:UTC|Date|Time)String|get(?:UTC)?(?:FullYear|Month|Date|Day|Hours|Minutes|Seconds|Milliseconds))$/;
const WORKS_OUT = /^(?:JSON\.(?:parse|stringify)|Math\.(?!random$)\w+|Date\.(?:parse|UTC)|Number\.\w+|encodeURIComponent|decodeURIComponent|btoa|atob|parseFloat|BigInt|crypto\.subtle\.(?:digest|sign))$/;
const ANSWERS = /^(?:c|ctx|context)\.(?:json|text|body|html|redirect|notFound|newResponse)$|^Response\.(?:json|redirect|error)$/;
/** `c.json(…)` and `new Response(…)`: an answer to the request, which no caller reads a value from. */
export const isAnswer = (node: ts.Expression, source: ts.SourceFile): boolean => { const value = strip(node); return ts.isCallExpression(value) ? ANSWERS.test(value.expression.getText(source)) : ts.isNewExpression(value) && value.expression.getText(source) === 'Response'; };

export function valuesIn(reading: Reading) {
  const { root, source } = reading;
  const outer = functionOf(root);
  const scopes = new Map<ts.Node, Map<string, Name>>();
  const unread = (kind: UnreadKind, why: string, node: ts.Node): Unread => ({ from: 'unknown', why, kind, at: reading.place(node), syntax: ts.isBinaryExpression(node) ? `${ts.SyntaxKind[node.kind]} ${node.operatorToken.getText(source)}` : ts.SyntaxKind[node.kind]! });

  // --- Names ---------------------------------------------------------------

  const declare = (scope: ts.Node, name: string): Name => {
    const names = scopes.get(scope) ?? scopes.set(scope, new Map()).get(scope)!;
    return names.get(name) ?? names.set(name, { given: [], added: [], written: [] }).get(name)!;
  };
  /** The declaration that a name stands for, from the place where it is written. */
  const lookup = (node: ts.Identifier): Name | null => {
    for (let at: ts.Node | undefined = node; at; at = at === root ? undefined : at.parent) { const found = scopes.get(at)?.get(node.text); if (found) return found; }
    return null;
  };
  const scopeOf = (node: ts.VariableDeclaration): ts.Node => {
    const block = (node.parent.flags & ts.NodeFlags.BlockScoped) !== 0;
    for (let at: ts.Node = node.parent; at !== root && at.parent; at = at.parent) if (ts.isFunctionLike(at) || (block && (ts.isBlock(at) || ts.isIterationStatement(at, false) || ts.isCaseBlock(at)))) return at;
    return root;
  };
  const give = (scope: ts.Node, name: ts.BindingName, value: Given, path: string[]): void => {
    if (ts.isIdentifier(name)) { declare(scope, name.text).given.push({ value, path }); return; }
    name.elements.forEach((element, i) => {
      if (!ts.isBindingElement(element)) return;
      const list = ts.isArrayBindingPattern(name);
      const key = element.propertyName ?? element.name;
      // `...rest` of an object has the fields that were not taken. Of a list it starts later, so its places are not the same.
      const field = element.dotDotDotToken ? (list ? null : []) : list ? [String(i)] : ts.isIdentifier(key) || ts.isStringLiteralLike(key) || ts.isNumericLiteral(key) ? [key.text] : ['[]'];
      give(scope, element.name, field === null ? null : value, field === null ? [] : [...path, ...field]);
      if (element.initializer) give(scope, element.name, { node: element.initializer }, []);
    });
  };
  const inner = (node: ts.Node, visit: (node: ts.Node) => void): void => { if (!reading.separate(node)) { visit(node); ts.forEachChild(node, (child) => inner(child, visit)); } };
  /** Functions that are called where they are written, or by a method of a list. */
  const callback = (node: ts.ArrowFunction | ts.FunctionExpression): void => {
    let use: ts.Node = node.parent;
    let from: ts.Node = node;
    while (ts.isParenthesizedExpression(use)) { from = use; use = use.parent; }
    const call = ts.isCallExpression(use) && use.arguments.includes(from as ts.Expression) ? use : null;
    const method = call && ts.isPropertyAccessExpression(call.expression) ? call.expression : null;
    const name = method?.name.text ?? '';
    node.parameters.forEach((item, i) => {
      if (item.initializer) give(node, item.name, { node: item.initializer }, []);
      const first = call?.arguments[0] === from;
      if (method && first && EACH.test(name) && (i === 0 || /[sS]ort/.test(name))) give(node, item.name, { node: method.expression }, ['[]']);
      else if (method && first && EACH.test(name) && i === 2) give(node, item.name, { node: method.expression }, []);
      else if (method && first && name === 'reduce' && i === 1) give(node, item.name, { node: method.expression }, ['[]']);
      else if (method && first && name === 'then' && i === 0) give(node, item.name, { node: method.expression }, []);
      else if (method && first && EACH.test(name) && i === 1 && ts.isIdentifier(item.name)) declare(node, item.name.text);
      else give(node, item.name, null, []);
    });
  };
  inner(root, (node) => {
    if (ts.isVariableDeclaration(node) && node !== root) {
      const list = node.parent.parent;
      const scope = scopeOf(node);
      if (ts.isForOfStatement(list) && list.initializer === node.parent) give(scope, node.name, { node: list.expression }, ['[]']);
      else if (ts.isForInStatement(list) && list.initializer === node.parent) give(scope, node.name, { node: list.expression }, ['[]']);
      else if (node.initializer) give(scope, node.name, { node: node.initializer }, []);
      else if (ts.isIdentifier(node.name)) declare(ts.isCatchClause(node.parent) ? node.parent : scope, node.name.text);
    } else if (node === root && ts.isVariableDeclaration(node) && node.initializer && outer === root) give(root, node.name, { node: node.initializer }, []);
    else if (isFunction(node) && !reading.own.has(node) && node !== outer) callback(node);
  });
  if ('parameters' in outer) (outer as ts.FunctionLikeDeclaration).parameters.forEach((item, index) => { give(outer, item.name, item.dotDotDotToken ? null : { index }, []); if (item.initializer) give(outer, item.name, { node: item.initializer }, []); });
  for (const one of reading.own) if (one !== outer && one !== root && ts.isFunctionLike(one)) one.parameters.forEach((item) => give(one, item.name, null, []));
  /** `({ session } = await load())` and `[a, b] = pair` give values to names that are already there. */
  const takeApart = (to: ts.Expression, value: Given, path: string[]): void => {
    const into = strip(to);
    if (ts.isIdentifier(into)) lookup(into)?.given.push({ value, path });
    else if (ts.isBinaryExpression(into) && into.operatorToken.kind === ts.SyntaxKind.EqualsToken) { takeApart(into.left, value, path); takeApart(into.left, { node: into.right }, []); }
    else if (ts.isArrayLiteralExpression(into)) into.elements.forEach((one, i) => (ts.isSpreadElement(one) ? takeApart(one.expression, null, []) : takeApart(one, value, [...path, String(i)])));
    else if (ts.isObjectLiteralExpression(into)) for (const item of into.properties) {
      if (ts.isShorthandPropertyAssignment(item)) { takeApart(item.name, value, [...path, item.name.text]); if (item.objectAssignmentInitializer) takeApart(item.name, { node: item.objectAssignmentInitializer }, []); }
      else if (ts.isPropertyAssignment(item)) takeApart(item.initializer, value, [...path, ts.isIdentifier(item.name) || ts.isStringLiteralLike(item.name) ? item.name.text : '[]']);
      else if (ts.isSpreadAssignment(item)) takeApart(item.expression, value, path);
    }
  };
  // A second time, when every name is known.
  const calls = new Map<string, ts.CallExpression[]>();
  inner(root, (node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const to = strip(node.left);
      const plain = [ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken].includes(node.operatorToken.kind);
      // `text += part` is the sum itself, which stands for a new value.
      const value = plain ? node.right : node;
      if (ts.isIdentifier(to)) lookup(to)?.given.push({ value: { node: value }, path: [] });
      else if (ts.isPropertyAccessExpression(to) || ts.isElementAccessExpression(to)) {
        const base = strip(to.expression);
        const key = ts.isPropertyAccessExpression(to) ? to.name.text : ts.isStringLiteralLike(to.argumentExpression) || ts.isNumericLiteral(to.argumentExpression) ? to.argumentExpression.text : null;
        if (ts.isIdentifier(base)) lookup(base)?.written.push({ field: key, node: value });
      } else if (ts.isArrayLiteralExpression(to) || ts.isObjectLiteralExpression(to)) {
        takeApart(to, { node: value }, []);
      }
    }
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    const method = node.expression.name.text;
    calls.set(method, [...(calls.get(method) ?? []), node]);
    const base = strip(node.expression.expression);
    if (ts.isIdentifier(base) && /^(?:push|unshift|splice|add|set)$/.test(method)) lookup(base)?.added.push(node);
    // It fills the bytes it is given.
    if (method === 'getRandomValues' && node.arguments[0]) { const to = strip(node.arguments[0]); if (ts.isIdentifier(to)) lookup(to)?.given.push({ value: { node }, path: [] }); }
    if (method === 'assign' && ts.isIdentifier(base) && base.text === 'Object' && node.arguments[0]) { const to = strip(node.arguments[0]); if (ts.isIdentifier(to)) lookup(to)?.written.push({ field: null, node }); }
  });
  /** Calls of a method with this name, anywhere in the function. */
  const later = (method: string): readonly ts.CallExpression[] => calls.get(method) ?? [];
  /** The one expression a name stands for. Null when it can be something else, or when something is added to it. */
  const onlyValue = (node: ts.Identifier): ts.Expression | null => {
    const name = lookup(node);
    const only = name?.given.length === 1 && !name.added.length ? name.given[0]! : null;
    return only && only.path.length === 0 && only.value && 'node' in only.value ? only.value.node : null;
  };

  // --- Values --------------------------------------------------------------

  // A long function gives one name many values, which rest on each other. Each expression is worked out once.
  const settled = new Map<ts.Node, Root>();
  const open = new Set<ts.Node>();
  const rootOf = (node: ts.Expression, depth = DEPTH): Root => {
    const value = same(node);
    const known = settled.get(value);
    if (known) return known;
    if (open.has(value)) return unread('limit', 'a value that is made from itself', value);
    open.add(value);
    const found = workOut(value, depth);
    open.delete(value);
    const large = ['object', 'layers', 'list', 'derived', 'either', 'outer'].includes(found.from) && JSON.stringify(found).length > SIZE;
    const kept: Root = (found.from === 'either' && found.of.length > WAYS) || large ? unread('limit', 'a value with too many ways to follow', value) : found;
    settled.set(value, kept);
    return kept;
  };
  const LITERAL: Root = { from: 'literal' };
  const derived = (parts: readonly ts.Expression[], depth: number): Root => ({ from: 'derived', of: parts.filter((one) => !isFunction(strip(one))).map((one) => rootOf(ts.isSpreadElement(one) ? one.expression : one, depth - 1)) });
  /** What a callback gives back: every `return` of its own. */
  const resultOf = (node: ts.Expression | undefined, depth: number): Root => {
    const fn = node && strip(node);
    if (!fn || !isFunction(fn)) return fn ? unread('call', 'a function that is named and not written here', fn) : LITERAL;
    if (!ts.isBlock(fn.body)) return rootOf(fn.body, depth - 1);
    const found: Root[] = [];
    const visit = (at: ts.Node): void => { if (ts.isFunctionLike(at) || ts.isClassLike(at)) return; if (ts.isReturnStatement(at)) found.push(at.expression ? rootOf(at.expression, depth - 1) : LITERAL); ts.forEachChild(at, visit); };
    ts.forEachChild(fn.body, visit);
    return found.length ? either(found) : LITERAL;
  };
  const itemsOf = (list: readonly ts.Expression[], depth: number): ListItem[] => list.flatMap((one): ListItem[] => {
    if (!ts.isSpreadElement(one)) return [{ root: ts.isOmittedExpression(one) ? LITERAL : rootOf(one, depth - 1) }];
    const from = rootOf(one.expression, depth - 1);
    return from.from === 'list' ? from.items : [{ many: true, root: readPath(from, ['[]']) }];
  });
  /** What `list.push(…)` and `map.set(k, v)` add, wherever they stand. */
  const addedTo = (name: Name, depth: number): ListItem[] => name.added.flatMap((call): ListItem[] => {
    const method = (call.expression as ts.PropertyAccessExpression).name.text;
    if (method === 'set') return [{ many: true, root: { from: 'list', items: call.arguments.map((one) => ({ root: rootOf(one, depth - 1) })) } }];
    return itemsOf(method === 'splice' ? call.arguments.slice(2) : call.arguments, depth).map((item) => ({ ...item, many: true }));
  });
  const nameRoot = (value: ts.Identifier, depth: number): Root => {
    const known = lookup(value);
    if (!known) {
      const around = reading.around();
      if (around?.knows(value)) { const of = around.rootOf(value); return of.from === 'literal' ? of : { from: 'outer', at: around.at, of }; }
      return reading.top(value.text) ? LITERAL : unread('name', `the name ${value.text} is not given a value here`, value);
    }
    const base = known.given.length ? either(known.given.map((one) => (one.value === null ? unread('caller', `${value.text} is given by a caller that is not followed`, value) : readPath('index' in one.value ? { from: 'param', index: one.value.index, path: [] } : rootOf(one.value.node, depth - 1), one.path)))) : LITERAL;
    if (known.added.length && ['list', 'either'].includes(base.from)) {
      const items = addedTo(known, depth);
      return base.from === 'list' ? { from: 'list', items: [...base.items.map((item) => (known.added.some((call) => /\.(?:unshift|splice)$/.test(call.expression.getText(source))) ? { ...item, many: true as const } : item)), ...items] } : either([base, { from: 'list', items }]);
    }
    if (known.written.length && ['object', 'layers'].includes(base.from)) return { from: 'layers', of: [...(base.from === 'layers' ? base.of : [base]), ...known.written.map(({ field, node }): Root => (field === null ? unread('object', 'a field with a name that is worked out', node) : { from: 'either', of: [{ from: 'object', fields: { [field]: rootOf(node, depth - 1) } }, { from: 'object', fields: {} }] }))] };
    // `bytes[i] = value`: the whole is made from what is written into it.
    if (known.written.length && ['list', 'derived', 'literal'].includes(base.from)) return either([base, { from: 'derived', of: known.written.map((one) => rootOf(one.node, depth - 1)) }]);
    return base;
  };
  /** A field that is written later, as in `row.owner = body.owner`, can be read as what was written. */
  const fieldOf = (base: ts.Expression, held: Root, field: string, depth: number): Root => {
    const name = ts.isIdentifier(base) && !['object', 'layers'].includes(held.from) ? lookup(base) : null;
    const written = name?.written.filter((one) => one.field === null || one.field === field) ?? [];
    return written.length ? either([readPath(held, [field]), ...written.map((one) => (one.field === null ? unread('object', 'a field with a name that is worked out', one.node) : rootOf(one.node, depth - 1)))]) : readPath(held, [field]);
  };
  const objectOf = (value: ts.ObjectLiteralExpression, depth: number): Root => {
    const layers: Root[] = [];
    let fields: Record<string, Root> = {};
    const close = (): void => { if (Object.keys(fields).length) layers.push({ from: 'object', fields }); fields = {}; };
    for (const item of value.properties) {
      if (ts.isSpreadAssignment(item)) { close(); const from = rootOf(item.expression, depth - 1); if (from.from === 'layers') layers.push(...from.of); else if (from.from !== 'literal') layers.push(from); continue; }
      const name = ts.isIdentifier(item.name) || ts.isStringLiteralLike(item.name) || ts.isNumericLiteral(item.name) ? item.name.text : null;
      const found = ts.isPropertyAssignment(item) ? rootOf(item.initializer, depth - 1) : ts.isShorthandPropertyAssignment(item) ? rootOf(item.name, depth - 1) : unread('syntax', 'a function that an object holds', item);
      if (name === null) { close(); layers.push(unread('object', 'a field with a name that is worked out', item)); } else fields[name] = found;
    }
    close();
    return layers.length === 1 && layers[0]!.from === 'object' ? layers[0]! : layers.length ? { from: 'layers', of: layers } : { from: 'object', fields: {} };
  };

  const callRoot = (value: ts.CallExpression, depth: number): Root => {
    const callee = strip(value.expression);
    const text = callee.getText(source).replace(/\?\./g, '.').replace(/^globalThis\./, '');
    const args = value.arguments;
    const word = args[0] && ts.isStringLiteralLike(strip(args[0])) ? (strip(args[0]) as ts.StringLiteralLike).text : null;
    const asked = /(?:^|\.)req\.(param|query|header|json|valid|parseBody|formData|text)$/.exec(text)?.[1];
    if (asked) return { from: 'request', name: ['param', 'query', 'header'].includes(asked) ? `${asked}:${word ?? `?${args[0]?.getText(source) ?? ''}`}` : 'body' };
    if (/^(?:c|ctx|context)\.get$/.test(text) && word) return { from: 'context', name: word, path: [] };
    if (/^crypto\.(?:randomUUID|getRandomValues)$|^(?:nanoid|uuid|uuidv4|ulid)$/.test(text)) return { from: 'made' };
    if (/^(?:Date\.now|Math\.random)$/.test(text)) return { from: 'time' };
    const itself: Root = { from: 'call', key: reading.key(value), path: [] };
    // A name that this function gives a value is not the one the language gives.
    const head = text.split('.')[0]!;
    const base = ts.isPropertyAccessExpression(callee) ? strip(callee.expression) : callee;
    const global = !(ts.isIdentifier(base) && base.text === head && lookup(base));
    if (global && args.length) {
      if (WORKS_OUT.test(text)) return derived(args, depth);
      if (text === 'Promise.all' || text === 'Promise.resolve' || (text === 'Array.from' && args.length === 1) || text === 'Object.freeze' || text === 'structuredClone') return rootOf(args[0]!, depth - 1);
      if (text === 'Array.of') return { from: 'list', items: itemsOf(args, depth) };
      if (text === 'Object.values') return { from: 'list', items: [{ many: true, root: readPath(rootOf(args[0]!, depth - 1), ['[]']) }] };
      if (text === 'Object.keys') return { from: 'list', items: [{ many: true, root: { from: 'derived', of: [readPath(rootOf(args[0]!, depth - 1), ['[]'])] } }] };
      if (text === 'Object.entries') { const each = readPath(rootOf(args[0]!, depth - 1), ['[]']); return { from: 'list', items: [{ many: true, root: { from: 'list', items: [{ root: { from: 'derived', of: [each] } }, { root: each }] } }] }; }
    }
    if (!ts.isPropertyAccessExpression(callee)) return itself;
    const method = callee.name.text;
    const found = prepared(callee.expression);
    if (found !== null) {
      const row = (path: string[]): Root => either(found.map((at) => ({ from: 'sql', at, path })));
      if (method === 'first') return row(word === null ? [] : [word]);
      if (method === 'all') return row(['()']);
      // What a write answers says which row it made or changed.
      if (method === 'run') return row(['run()']);
    }
    // `const [one, two] = await DB.batch([first, second])`: the answers stand in the order of the statements.
    if (method === 'batch' && args.length === 1) {
      const list = strip(args[0]!);
      const written = ts.isIdentifier(list) ? onlyValue(list) : list;
      if (written && ts.isArrayLiteralExpression(strip(written))) return { from: 'list', items: (strip(written) as ts.ArrayLiteralExpression).elements.map((one): ListItem => { const at = ts.isSpreadElement(one) ? null : prepared(one); return { root: at ? either(at.map((place) => ({ from: 'sql', at: place, path: ['()'] }))) : unread('call', 'an answer of a statement that is not written in the batch', one), ...(ts.isSpreadElement(one) ? { many: true as const } : {}) }; }) };
    }
    const on = callee.expression;
    if (method === 'then') return args.length === 1 ? resultOf(args[0], depth) : either([resultOf(args[0], depth), resultOf(args[1], depth)]);
    if (method === 'catch') return either([rootOf(on, depth - 1), resultOf(args[0], depth)]);
    if (KEEPS.test(method)) return rootOf(on, depth - 1);
    if (SAYS.test(method)) return LITERAL;
    if (method === 'map') return { from: 'list', items: [{ many: true, root: resultOf(args[0], depth) }] };
    if (method === 'flatMap') return { from: 'list', items: [{ many: true, root: readPath(resultOf(args[0], depth), ['[]']) }] };
    if (ONE_OF.test(method)) { const list = rootOf(on, depth - 1); return list.from === 'config' ? itself : readPath(list, ['[]']); }
    if (method === 'toISOString' || method === 'getTime') { const when = rootOf(on, depth - 1); return when.from === 'time' ? when : { from: 'derived', of: [when] }; }
    if (REWRITES.test(method)) return derived([on, ...args], depth);
    if (method === 'concat') { const list = rootOf(on, depth - 1); return list.from === 'list' ? { from: 'list', items: [...list.items, ...args.map((one): ListItem => { const more = rootOf(one, depth - 1); return { many: true, root: more.from === 'list' ? readPath(more, ['[]']) : either([more, readPath(more, ['[]'])]) }; })] } : derived([on, ...args], depth); }
    // `byId.get(key)` of a `Map` that is filled here gives one of its values.
    if (method === 'get') { const map = rootOf(on, depth - 1); const ways = map.from === 'either' ? map.of : [map]; if (ways.every((one) => one.from === 'list')) return readPath(map, ['[]', '1']); }
    return itself;
  };

  const workOut = (value: ts.Expression, depth: number): Root => {
    if (depth < 0) return unread('limit', 'the value is passed on too often to follow', value);
    if (ts.isStringLiteralLike(value) || ts.isNumericLiteral(value) || ts.isBigIntLiteral(value) || ts.isRegularExpressionLiteral(value) || ts.isTypeOfExpression(value) || ts.isVoidExpression(value) || ts.isDeleteExpression(value) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(value.kind) || (ts.isIdentifier(value) && ['undefined', 'NaN', 'Infinity'].includes(value.text))) return LITERAL;
    if (ts.isPrefixUnaryExpression(value)) return value.operator === ts.SyntaxKind.ExclamationToken || ts.isNumericLiteral(strip(value.operand)) ? LITERAL : value.operator === ts.SyntaxKind.PlusToken ? rootOf(value.operand, depth - 1) : derived([value.operand], depth);
    if (ts.isPostfixUnaryExpression(value)) return derived([value.operand], depth);
    if (ts.isIdentifier(value)) return nameRoot(value, depth);
    if (ts.isPropertyAccessExpression(value)) {
      const base = strip(value.expression);
      const holder = ts.isPropertyAccessExpression(base) ? base.name.text : ts.isIdentifier(base) ? base.text : '';
      if (holder === 'env' && /^[A-Z]/.test(value.name.text)) return { from: 'config', name: value.name.text };
      const person = rootOf(value.expression, depth - 1);
      return fieldOf(base, person, value.name.text, depth);
    }
    if (ts.isElementAccessExpression(value)) { const at = strip(value.argumentExpression); return fieldOf(strip(value.expression), rootOf(value.expression, depth - 1), ts.isStringLiteralLike(at) || ts.isNumericLiteral(at) ? at.text : '[]', depth); }
    if (ts.isBinaryExpression(value)) {
      const kind = value.operatorToken.kind;
      if ([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(kind)) return either([rootOf(value.left, depth - 1), rootOf(value.right, depth - 1)]);
      // `a && b` is `b`, or something empty.
      if (kind === ts.SyntaxKind.AmpersandAmpersandToken || kind === ts.SyntaxKind.CommaToken || kind === ts.SyntaxKind.EqualsToken) return rootOf(value.right, depth - 1);
      if ((kind >= ts.SyntaxKind.LessThanToken && kind <= ts.SyntaxKind.GreaterThanEqualsToken) || (kind >= ts.SyntaxKind.EqualsEqualsToken && kind <= ts.SyntaxKind.ExclamationEqualsEqualsToken) || kind === ts.SyntaxKind.InKeyword || kind === ts.SyntaxKind.InstanceOfKeyword) return LITERAL;
      // `total += x` rests on what the name had before, which is another of its values.
      if (kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment) return derived([value.right], depth);
      return derived([value.left, value.right], depth);
    }
    if (ts.isTemplateExpression(value)) return derived(value.templateSpans.map((span) => span.expression), depth);
    if (ts.isConditionalExpression(value)) return either([rootOf(value.whenTrue, depth - 1), rootOf(value.whenFalse, depth - 1)]);
    if (ts.isObjectLiteralExpression(value)) return objectOf(value, depth);
    if (ts.isArrayLiteralExpression(value)) return { from: 'list', items: itemsOf(value.elements, depth) };
    if (ts.isNewExpression(value)) {
      const made = value.expression.getText(source);
      const args = value.arguments ?? [];
      if (made === 'Date') return args.length ? derived(args, depth) : { from: 'time' };
      if (made === 'Set' || made === 'Map') return args[0] ? either([rootOf(args[0], depth - 1), { from: 'list', items: [] }]) : { from: 'list', items: [] };
      if (/^(?:URL|URLSearchParams|TextEncoder|TextDecoder|Uint8Array)$/.test(made)) return derived(args, depth);
      return unread('object', 'an object that is made here', value);
    }
    if (ts.isCallExpression(value)) return callRoot(value, depth);
    // `await sql`SELECT …``: the rows of a tagged template.
    if (ts.isTaggedTemplateExpression(value) && sqlClauses(reading.text(value.template)).length) return { from: 'sql', at: reading.byte(value.template), path: ['()'] };
    return unread('syntax', isFunction(value) ? 'a function' : 'a value that is worked out here', value);
  };

  // --- Statements ----------------------------------------------------------

  /** `env.DB.prepare(TEXT).bind(…)`: where each text stands that it can be made from. */
  const prepared = (node: ts.Expression, depth = 6): number[] | null => {
    const at = strip(node);
    if (depth === 0) return null;
    if (ts.isIdentifier(at)) { const only = onlyValue(at); return only && prepared(only, depth - 1); }
    if (ts.isConditionalExpression(at)) { const [one, other] = [prepared(at.whenTrue, depth - 1), prepared(at.whenFalse, depth - 1)]; return one && other && [...new Set([...one, ...other])]; }
    if (!ts.isCallExpression(at) || !ts.isPropertyAccessExpression(at.expression)) return null;
    if (at.expression.name.text === 'prepare') return at.arguments[0] ? texts(at.arguments[0]).map((text) => reading.byte(text)) : null;
    return at.expression.name.text === 'bind' ? prepared(at.expression.expression, depth - 1) : null;
  };
  /** The text a statement is made from. `const text = own ? A : B` can be either. */
  const texts = (node: ts.Expression, depth = 6): ts.Expression[] => {
    const value = strip(node);
    if (ts.isConditionalExpression(value)) return [...texts(value.whenTrue, depth), ...texts(value.whenFalse, depth)];
    const only = ts.isIdentifier(value) && depth > 0 ? onlyValue(value) : null;
    return only ? texts(only, depth - 1) : [value];
  };

  return {
    rootOf, lookup, onlyValue, prepared, later, unread, root,
    named: reading.named,
    /** Start of the function, by which `origin.ts` finds it again. */
    at: reading.byte(root),
    /** Whether the name belongs to this function or to one around it. */
    knows: (node: ts.Identifier): boolean => lookup(node) !== null || (reading.around()?.knows(node) ?? false),
  };
}
