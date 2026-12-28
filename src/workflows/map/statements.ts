/**
 * Which value goes to which column of a statement, also when neither is written in one piece (#216).
 *
 * D1 takes exactly as many values as the text has marks. So the values after a list of unknown length still belong to
 * the last marks, a list can only fill what is left between, and of two texts and two lists only those of one length fit.
 * What cannot be placed is counted, never guessed.
 */
import ts from 'typescript';
import { sqlSlots, type SqlPart, type SqlSlot } from '../../graph/index.ts';
import { either, functionOf, readPath, strip, type Root, type Values } from './values.ts';

export interface Given { root: Root; /** Any number of values like it. */ many?: true }
export interface Placed { slots: (SqlSlot & { root: Root; /** The comparison need not hold for the row to be chosen. */ loose?: true })[]; /** Values that go into a part made at run time, so their column is not known. */ unplaced: number }
/** Most ways to write the values of one statement. */
const WAYS = 8;

/** Null when these values cannot be the ones of this text. */
export function place(text: string, given: readonly Given[], template = false): Placed | null {
  const read = sqlSlots(text, template);
  if (!read) return null;
  loosen(text, template, read);
  const { parts, slots } = read;
  const any = (list: readonly Given[]): Root => either(list.map((one) => one.root));
  if (parts === null) {
    if (given.some((one) => one.many)) return { slots: slots.map((slot) => ({ ...slot, root: any(given) })), unplaced: 0 };
    return given.length === slots.length ? { slots: slots.map((slot, i) => ({ ...slot, root: element(slot, given[i]!.root) })), unplaced: 0 } : null;
  }
  const values = new Map<SqlPart, Root>();
  let [left, right, first, last] = [0, parts.length, 0, given.length];
  const fits = (part: SqlPart, one: Given): boolean => ('hole' in part ? part.hole === 'list' && one.many === true : one.many !== true);
  while (left < right && first < last && fits(parts[left]!, given[first]!)) values.set(parts[left++]!, given[first++]!.root);
  while (left < right && first < last && fits(parts[right - 1]!, given[last - 1]!)) values.set(parts[--right]!, given[--last]!.root);
  const [rest, over] = [parts.slice(left, right), given.slice(first, last)];
  const holes = rest.filter((part) => 'hole' in part);
  if (rest.some((part) => !('hole' in part)) && !over.length) return null;
  if (over.length && !rest.length) { if (over.some((one) => !one.many)) return null; }
  // Between two lists of unknown length each mark can get any of what is left.
  for (const part of rest) if ('slot' in part && over.length) values.set(part, any(over));
  const hidden = over.length > 0 && holes.some((part) => 'hole' in part && part.hole === 'other');
  return { slots: parts.flatMap((part) => ('slot' in part && values.has(part) ? [{ ...part.slot, root: element(part.slot, values.get(part)!) }] : [])), unplaced: hidden ? over.length : 0 };
}
/**
 * `(owner = ?) = 0`, `CASE WHEN owner = ? …`, `'admin' = (SELECT role …)` and one arm of a `UNION` choose rows that do not
 * meet the comparison too. The value then counts as one of any other comparison.
 */
function loosen(text: string, template: boolean, { slots, parts }: { slots: SqlSlot[]; parts: SqlPart[] | null }): void {
  const bare = text.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, (one) => (one[0] === "'" ? `'${'x'.repeat(one.length - 2)}'` : ' '.repeat(one.length)));
  const marks = [...bare.matchAll(template ? /\?(\d*)|\u0001/g : /\?(\d*)/g)];
  const all = /\b(?:UNION|EXCEPT|INTERSECT)\b/i.test(bare);
  for (const [i, mark] of marks.entries()) {
    const slot = slots[mark[1] ? Number(mark[1]) - 1 : i];
    if (!slot || slot.use !== 'where' || (parts === null && !mark[1])) continue;
    if (all || weak(bare, mark.index)) Object.assign(slot, { op: 'other', loose: true });
  }
}
/** The brackets around a place, innermost first, and whether what stands around them asks for something else than a match. */
const weak = (text: string, at: number): boolean => {
  const before = text.slice(0, at);
  if ((before.match(/\bCASE\b/gi)?.length ?? 0) > (before.match(/\bEND\b/gi)?.length ?? 0)) return true;
  for (let i = at - 1, depth = 0; i >= 0; i -= 1) {
    if (text[i] === ')') depth += 1;
    if (text[i] !== '(' || depth-- > 0) continue;
    depth = 0;
    let end = i;
    for (let open = 0; end < text.length; end += 1) { if (text[end] === '(') open += 1; if (text[end] === ')' && (open -= 1) === 0) break; }
    const [left, right, inner] = [text.slice(0, i).trimEnd(), text.slice(end + 1), text.slice(i + 1, end)];
    // A function such as `LOWER(?)` stands in a comparison of its own.
    if (/^\s*SELECT\b/i.test(inner)) { if (/=$/.test(left) && !/[\w"`\])]\s*=$/.test(left)) return true; }
    else if (/[=<>]|\bIS\b|\bIN\b/i.test(inner) && (/^\s*(?:[=<>!+*/-]|IS\b|IN\b|NOT\b)/i.test(right) || /[=<>+*/-]$/.test(left))) return true;
  }
  return false;
};
/** `json_each(?)` gets the text of a list. The column is held to what is in the list. */
const element = (slot: SqlSlot, root: Root): Root => {
  if (slot.json !== true) return root;
  const ways = root.from === 'either' ? root.of : [root];
  return either(ways.map((one) => (one.from === 'derived' && one.of.length === 1 ? readPath(one.of[0]!, ['[]']) : one)));
};

/** The values that one function gives to the statement whose text stands at `node`, in each way it can be made. */
export function givenTo(node: ts.Node, values: Values, depth = 2): Given[][] {
  const { rootOf, lookup, later } = values;
  const cross = (one: Given[][], other: Given[][]): Given[][] => one.flatMap((a) => other.map((b) => [...a, ...b]));
  /** A list that is written out, or whatever else a spread can give. */
  const lists = (node: ts.Expression, use: ts.Node, depth: number): Given[][] => {
    const value = strip(node);
    const opaque = (): Given[][] => { const from = rootOf(value); return from.from === 'list' ? [from.items] : [[{ many: true, root: readPath(from, ['[]']) }]]; };
    if (depth < 0) return opaque();
    if (ts.isArrayLiteralExpression(value)) return all(value.elements, use, depth - 1);
    if (ts.isConditionalExpression(value)) return [...lists(value.whenTrue, use, depth - 1), ...lists(value.whenFalse, use, depth - 1)];
    if (ts.isBinaryExpression(value) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(value.operatorToken.kind)) return [...lists(value.left, use, depth - 1), ...lists(value.right, use, depth - 1)];
    if (!ts.isIdentifier(value)) return opaque();
    const name = lookup(value);
    const only = name?.given.length === 1 && name.given[0]!.path.length === 0 ? name.given[0]!.value : null;
    if (!name || !only || !('node' in only)) return opaque();
    if (!name.added.length) return lists(only.node, use, depth - 1);
    return grown(only.node, name.added, use, depth) ?? opaque();
  };
  /** `const values = [a]; if (b) values.push(b); values.push(id);`: `a` is always first and `id` always last. */
  const grown = (start: ts.Expression, added: readonly ts.CallExpression[], use: ts.Node, depth: number): Given[][] | null => {
    if (added.some((call) => (call.expression as ts.PropertyAccessExpression).name.text !== 'push')) return null;
    const list = strip(start);
    if (!ts.isArrayLiteralExpression(list)) return null;
    const home = blockOf(start);
    // A list that grows in a loop around its use holds what earlier turns added.
    if (!home || ![...added, use].every((one) => around(one, home) && sameFunction(one, home))) return null;
    const before = added.filter((call) => call.getStart() < use.getStart());
    if (before.length !== added.length && loops(use, home)) return null;
    const tail: ts.CallExpression[] = [];
    // The last ones count from the end, as long as each of them always runs.
    for (const call of [...before].reverse()) { if (!ts.isExpressionStatement(call.parent) || call.parent.parent !== home) break; tail.unshift(call); }
    const between = before.slice(0, before.length - tail.length).flatMap((call) => all(call.arguments, use, depth - 1).flat()).map((one): Given => ({ ...one, many: true }));
    return cross(cross(all(list.elements, use, depth - 1), [between]), tail.reduce<Given[][]>((sum, call) => cross(sum, all(call.arguments, use, depth - 1)), [[]]));
  };
  const all = (list: readonly ts.Expression[], use: ts.Node, depth: number): Given[][] => {
    const found = list.reduce<Given[][]>((sum, one) => (sum.length > WAYS ? sum : cross(sum, ts.isSpreadElement(one) ? lists(one.expression, use, depth) : [[{ root: rootOf(one) }]])), [[]]);
    return found.length <= WAYS ? found : [[{ many: true, root: { from: 'unknown', kind: 'limit', why: 'more ways to write the values than are followed' } }]];
  };

  /** What `.bind(…)` gives to a prepared statement, wherever it is called on it. */
  const bound = (call: ts.Node, depth = 4): Given[][] => {
    const up = arm(call);
    const parent = up.parent;
    if (ts.isPropertyAccessExpression(parent)) return parent.name.text === 'bind' && ts.isCallExpression(parent.parent) ? all(parent.parent.arguments, parent.parent, 4) : [[]];
    if (depth > 0 && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
      const name = lookup(parent.name);
      return later('bind').filter((one) => { const on = strip((one.expression as ts.PropertyAccessExpression).expression); return ts.isIdentifier(on) && lookup(on) === name; }).flatMap((one) => all(one.arguments, one, 4));
    }
    return [[]];
  };
  const up = arm(node);
  const parent = up.parent;
  if (ts.isTaggedTemplateExpression(parent)) return ts.isTemplateExpression(node) ? [node.templateSpans.map((span) => ({ root: rootOf(span.expression) }))] : [[]];
  if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) && parent.arguments[0] === up) {
    if (parent.expression.name.text === 'prepare') return bound(parent);
    // `sql.unsafe(text, [a, b])`.
    if (parent.expression.name.text === 'unsafe') return parent.arguments[1] ? lists(parent.arguments[1], parent, 4) : [[]];
    return [];
  }
  // `add('DELETE …')`: a function of this file prepares the text it is given.
  if (depth > 0 && ts.isCallExpression(parent) && ts.isIdentifier(parent.expression)) {
    const slot = parent.arguments.indexOf(up as ts.Expression);
    const taker = slot < 0 || parent.arguments.slice(0, slot).some(ts.isSpreadElement) ? null : values.named(parent.expression);
    const takes = taker ? functionOf(taker.root) : null;
    const name = takes && ts.isFunctionLike(takes) ? takes.parameters[slot]?.name : undefined;
    if (!taker || !takes || !name || !ts.isIdentifier(name)) return [];
    const uses = taker.later('prepare').filter((call) => { const text = call.arguments[0] && strip(call.arguments[0]); return text !== undefined && ts.isIdentifier(text) && taker.lookup(text) === taker.lookup(name); });
    if (uses.length !== 1) return [];
    const argument = (index: number): Root | null => { const one = parent.arguments[index]; return !one ? { from: 'literal' } : parent.arguments.slice(0, index + 1).some(ts.isSpreadElement) ? null : rootOf(one); };
    return givenTo(uses[0]!.arguments[0]!, taker, depth - 1).map((way) => way.flatMap((one): Given[] => {
      // `.bind(...values, id)`, with `values` written out in the call.
      const list = one.many && one.root.from === 'param' && one.root.path.join() === '[]' ? argument(one.root.index) : null;
      return list?.from === 'list' ? list.items : [{ ...one, root: asSeen(one.root, argument, values.at) }];
    }));
  }
  // The text is kept first, alone or among others: `for (const text of TEXTS[kind]) DB.prepare(text).bind(id)`.
  const keeps = (expression: ts.Expression, depth: number): boolean => {
    let at = strip(expression);
    while (ts.isPropertyAccessExpression(at) || ts.isElementAccessExpression(at)) at = strip(at.expression);
    if (around(node, at)) return true;
    return depth > 0 && ts.isIdentifier(at) && (lookup(at)?.given.some((one) => one.value !== null && 'node' in one.value && keeps(one.value.node, depth - 1)) ?? false);
  };
  const uses = later('prepare').filter((call) => call.arguments[0] !== undefined && ts.isIdentifier(baseOf(call.arguments[0])) && !around(node, call) && keeps(call.arguments[0], 4));
  return uses.length && uses.length <= WAYS ? uses.flatMap((call) => bound(call)) : [];
}
/** A value of the called function, as the caller knows it. A row or a call of the called function has no name here. */
function asSeen(root: Root, argument: (index: number) => Root | null, here: number): Root {
  const lost: Root = { from: 'unknown', kind: 'statement', why: 'a value of the function that prepares the statement' };
  const next = (one: Root): Root => asSeen(one, argument, here);
  switch (root.from) {
    case 'param': { const value = argument(root.index); return value ? readPath(value, root.path) : lost; }
    case 'outer': return root.at === here ? root.of : root;
    case 'call': case 'sql': return lost;
    case 'either': return either(root.of.map(next));
    case 'derived': case 'layers': return { ...root, of: root.of.map(next) };
    case 'list': return { from: 'list', items: root.items.map((item) => ({ ...item, root: next(item.root) })) };
    case 'object': return { from: 'object', fields: Object.fromEntries(Object.entries(root.fields).map(([name, one]) => [name, next(one)])) };
    default: return root;
  }
}
const baseOf = (node: ts.Expression): ts.Expression => { let at = strip(node); while (ts.isPropertyAccessExpression(at) || ts.isElementAccessExpression(at)) at = strip(at.expression); return at; };
const around = (inner: ts.Node, outer: ts.Node): boolean => { for (let at: ts.Node | undefined = inner; at; at = at.parent) if (at === outer) return true; return false; };
/** Out of brackets and out of either side of `a ? b : c`. */
const arm = (node: ts.Node): ts.Node => { let at = node; while (ts.isParenthesizedExpression(at.parent) || ts.isAsExpression(at.parent) || ts.isNonNullExpression(at.parent) || (ts.isConditionalExpression(at.parent) && at.parent.condition !== at)) at = at.parent; return at; };
const blockOf = (node: ts.Node): ts.Node | null => { for (let at: ts.Node | undefined = node.parent; at; at = at.parent) if (ts.isBlock(at) || ts.isSourceFile(at) || ts.isCaseClause(at)) return at; return null; };
const sameFunction = (node: ts.Node, home: ts.Node): boolean => { for (let at = node.parent; at && at !== home; at = at.parent) if (ts.isFunctionLike(at)) return false; return true; };
const loops = (node: ts.Node, home: ts.Node): boolean => { for (let at = node.parent; at && at !== home; at = at.parent) if (ts.isIterationStatement(at, false)) return true; return false; };

/** The columns of a statement with what each can get, over every way that fits. Null when none does. */
export function slotsOf(text: string, ways: readonly Given[][], template: boolean): Placed | null {
  const fit = ways.flatMap((given) => { const found = place(text, given, template); return found ? [found] : []; });
  if (!fit.length) return null;
  const most = fit.reduce((one, other) => (other.slots.length > one.slots.length ? other : one));
  // A way that places fewer values leaves the others without a column.
  const short = Math.max(...fit.map((one) => most.slots.length - one.slots.length + one.unplaced));
  if (fit.some((one) => one.slots.length !== most.slots.length)) return { slots: [], unplaced: Math.max(1, short) };
  return { slots: most.slots.map((slot, i) => ({ ...slot, root: either(fit.map((one) => one.slots[i]!.root)) })), unplaced: Math.max(...fit.map((one) => one.unplaced)) };
}
