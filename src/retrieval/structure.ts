import ts from 'typescript';
import type { Block } from '../intake/index.ts';

/** Above this a declaration is cut, at its own statements. Below it, it stays whole. */
const WHOLE = 1600, PIECE = 1100;
const HTTP = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'options', 'head']);

/** One-based inclusive line ranges with the names that lead to them. */
type Unit = { start: number; end: number; heading: string[] };

function blocks(lines: string[], units: Unit[]): Block[] {
  return units.flatMap(({ start, end, heading }) => {
    while (start < end && !lines[start - 1]!.trim()) start++;
    while (end > start && !lines[end - 1]!.trim()) end--;
    const text = lines.slice(start - 1, end).join('\n');
    // A lone bracket says nothing and would only take a place in a ranking.
    return /[\p{L}\p{N}]/u.test(text) ? [{ text, heading: [...heading], locator: { kind: 'lines' as const, start, end } }] : [];
  });
}

const literal = (n: ts.Node | undefined) => (n && ts.isStringLiteralLike(n) ? n.text : null);
/** `const [open, setOpen] = useState()` declares two names. */
const bound = (n: ts.BindingName): string[] => (ts.isIdentifier(n) ? [n.text] : n.elements.flatMap((e) => (ts.isOmittedExpression(e) ? [] : bound(e.name))));
/** What a reader of a page would call an element: its label, its place or the text on it. */
const LABELS = new Set(['path', 'to', 'href', 'id', 'name', 'title', 'label', 'aria-label', 'placeholder', 'heading']);
function elementName(n: ts.JsxElement | ts.JsxSelfClosingElement, inside = true): string | null {
  const open = ts.isJsxElement(n) ? n.openingElement : n, words: string[] = [];
  for (const a of open.attributes.properties) if (ts.isJsxAttribute(a) && ts.isIdentifier(a.name) && LABELS.has(a.name.text) && a.initializer && ts.isStringLiteral(a.initializer)) words.push(a.initializer.text);
  const text = ts.isJsxElement(n) ? n.children.filter(ts.isJsxText).map((t) => t.text.trim()).filter(Boolean).join(' ') : '';
  if (/^h[1-6]$|^button$/i.test(ts.isIdentifier(open.tagName) ? open.tagName.text : '') && text) words.push(text);
  // A plain wrapper goes by the names of what it holds.
  if (!words.length && inside && ts.isJsxElement(n)) words.push(...n.children.flatMap((c) => (ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c) ? elementName(c, false) ?? [] : [])).slice(0, 4));
  return words.length ? words.join(' ').slice(0, 80) : null;
}
/** What a node declares: a symbol, or the route it registers. */
function nameOf(n: ts.Node, whole = true): string | null {
  if (ts.isVariableStatement(n)) return n.declarationList.declarations.flatMap((d) => bound(d.name)).join(' ') || null;
  if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) return elementName(n, whole);
  if (ts.isExpressionStatement(n)) {
    const call = ts.isAwaitExpression(n.expression) ? n.expression.expression : n.expression;
    if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return null;
    const verb = call.expression.name.text, path = literal(call.arguments[0]);
    return path?.startsWith('/') && (HTTP.has(verb) || verb === 'route' || verb === 'use') ? `${verb.toUpperCase()} ${path}` : null;
  }
  if (ts.isExportAssignment(n)) return 'default';
  if ((ts.isPropertyAssignment(n) || ts.isMethodDeclaration(n) || ts.isPropertyDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n)) && (ts.isIdentifier(n.name) || ts.isStringLiteralLike(n.name) || ts.isPrivateIdentifier(n.name))) return n.name.text;
  if (ts.isConstructorDeclaration(n)) return 'constructor';
  return (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isEnumDeclaration(n) || ts.isModuleDeclaration(n)) && n.name ? n.name.text : null;
}

/** Line ends that the compiler counts and Git does not. With one of them, no position could be trusted. */
const ODD_LINES = /\r(?!\n)|[\u2028\u2029]/;
/** Parsed with the compiler's own scanner. Nothing is type checked, resolved or run. */
function script(path: string, text: string, lines: string[]): Unit[] {
  const kind = /\.tsx$/.test(path) ? ts.ScriptKind.TSX : /\.ts$/.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.JSX;
  const f = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, kind);
  const at = (pos: number) => f.getLineAndCharacterOfPosition(pos).line + 1;
  const size = (a: number, b: number) => { let n = 0; for (let i = a; i <= b; i++) n += lines[i - 1]!.length + 1; return n; };
  /** A comment directly above belongs to the declaration. One set apart by a blank line stands alone. */
  const first = (n: ts.Node, floor: number) => {
    let line = at(n.getStart(f));
    for (const c of (ts.getLeadingCommentRanges(text, n.getFullStart()) ?? []).reverse()) { if (at(c.end) < line - 1 || at(c.pos) < floor) break; line = Math.min(line, at(c.pos)); }
    return Math.max(line, floor);
  };
  const small = (n: ts.Node) => (ts.isVariableStatement(n) ? 'value' : ts.isImportDeclaration(n) || ts.isExportDeclaration(n) ? 'link' : ts.isExpressionStatement(n) && nameOf(n) === null ? 'step' : null);
  const out: Unit[] = [];
  const cut = (nodes: ts.Node[], from: number, to: number, heading: string[], pack: boolean) => {
    let cursor = from, names: string[] = [], run: string | null = null, last = from;
    const flush = (end: number) => { if (end >= cursor) out.push({ start: cursor, end, heading: names.length ? [...heading, names.join(' ')] : heading }); cursor = Math.max(cursor, end + 1); names = []; };
    for (const n of nodes) {
      const start = first(n, cursor), end = at(n.getEnd()), big = size(start, end) > WHOLE, name = nameOf(n, !big);
      if (end < cursor) continue;
      if (big) {
        flush(start - 1);
        const inner: ts.Node[] = []; ts.forEachChild(n, (c) => { inner.push(c); });
        // A wrapper with one line of its own is passed through until something can be cut.
        cut(inner, cursor, end, name ? [...heading, name] : heading, true);
        cursor = Math.max(cursor, end + 1);
        continue;
      }
      // Declarations on touching lines are one group, such as a table of limits. Anything else starts its own unit.
      const kind = small(n);
      if (size(cursor, end) > PIECE || (!pack && (start > last + 1 || !kind || kind !== run))) flush(start - 1);
      if (name) names.push(name);
      run = kind; last = end;
      if (!pack && !kind) flush(end);
    }
    flush(to);
  };
  cut([...f.statements], 1, lines.length, [], false);
  return out;
}

/** Statements end with a semicolon at the end of a line. A trigger body holds several, up to its END. */
function sql(lines: string[]): Unit[] {
  const out: Unit[] = [];
  let start = 1, trigger = false, name = '';
  lines.forEach((l, i) => {
    const m = /^\s*(?:CREATE\s+(?:UNIQUE\s+|TEMP(?:ORARY)?\s+|VIRTUAL\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE|DROP\s+(?:TABLE|INDEX|TRIGGER|VIEW)(?:\s+IF\s+EXISTS)?|INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+["'`]?([\w.]+)/i.exec(l);
    if (m && !name) name = m[1]!;
    if (/^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(l)) trigger = true;
    if (/;\s*(?:--.*)?$/.test(l) && (!trigger || /^\s*END\s*;/i.test(l))) { out.push({ start, end: i + 1, heading: name ? [name] : [] }); start = i + 2; trigger = false; name = ''; }
  });
  if (start <= lines.length) out.push({ start, end: lines.length, heading: name ? [name] : [] });
  // One-line statements such as indexes and seeds sit together, while they are about the same thing.
  const joined: Unit[] = [];
  for (const u of out) {
    const last = joined.at(-1), len = (x: Unit) => lines.slice(x.start - 1, x.end).join('\n').length;
    if (last && last.heading[0] === u.heading[0] && last.end + 1 === u.start && len(last) + len(u) < PIECE) last.end = u.end; else joined.push({ ...u });
  }
  return joined;
}

/** Languages whose nesting is indentation: a cut goes at the shallowest line that opens a named part. */
function indented(lines: string[], opens: RegExp, comment: RegExp, depths: number[]): Unit[] {
  const cut = (from: number, to: number, heading: string[], depth: number): Unit[] => {
    if (depth >= depths.length) return [{ start: from, end: to, heading }];
    const starts: { line: number; name: string }[] = [];
    for (let i = from; i <= to; i++) {
      const l = lines[i - 1]!, m = l.length - l.trimStart().length === depths[depth] ? opens.exec(l.trimStart()) : null;
      if (!m) continue;
      let s = i;
      while (s > from && s - 1 > (starts.at(-1)?.line ?? from - 1) && comment.test(lines[s - 2]!)) s--;
      starts.push({ line: s, name: m.slice(1).find((x) => x) ?? '' });
    }
    const out: Unit[] = [];
    if (!starts.length) return [{ start: from, end: to, heading }];
    if (starts[0]!.line > from) out.push({ start: from, end: starts[0]!.line - 1, heading });
    starts.forEach((s, k) => {
      const end = (starts[k + 1]?.line ?? to + 1) - 1, h = s.name ? [...heading, s.name] : heading;
      out.push(...(lines.slice(s.line - 1, end).join('\n').length > WHOLE ? cut(s.line, end, h, depth + 1) : [{ start: s.line, end, heading: h }]));
    });
    return out;
  };
  return cut(1, lines.length, [], 0);
}

/** Joins neighbours that are short on their own, so that a workflow's schedule stays beside the words that say what it does. */
function packed(lines: string[], units: Unit[]): Unit[] {
  const out: Unit[] = [];
  for (const u of units) {
    const last = out.at(-1);
    if (last && lines.slice(last.start - 1, u.end).join('\n').length <= PIECE) { last.end = u.end; for (const h of u.heading) if (!last.heading.includes(h)) last.heading.push(h); } else out.push({ ...u, heading: [...u.heading] });
  }
  return out;
}

/** A workflow's own name leads to each of its parts, also to a step far below it. */
function workflow(lines: string[], units: Unit[]): Unit[] {
  const name = lines.map((l) => /^name:\s*(.+)$/.exec(l)?.[1]).find((x) => x)?.replace(/^['"]|['"]$/g, '');
  return units.map((u) => ({ ...u, heading: ['workflow', ...(name && !u.heading.includes(name) ? [name] : []), ...u.heading] }));
}
const yaml = (path: string, lines: string[]): Unit[] => { const u = packed(lines, indented(lines, /^([\w.-]+):|^- (?:name|uses|id|run):\s*(.*)$/, /^\s*#/, [0, 2, 6])); return /(?:^|\/)\.github\/workflows\//.test(path) ? workflow(lines, u) : u; };
/** A section such as `[[queues.consumers]]` is known by the queue or binding it is about. */
const sections = (lines: string[], units: Unit[]): Unit[] => units.map((u) => {
  const about = lines.slice(u.start - 1, u.end).flatMap((l) => /^\s*(?:name|binding|queue|database_name|class_name|service|pattern)\s*=\s*"([^"]+)"/.exec(l)?.[1] ?? []);
  return { ...u, heading: [...u.heading, ...new Set(about)].slice(0, 6) };
});

/** Splits a file along its own structure, so that a passage is a whole thing with a name. Null means: no rule for this file. */
export function structureBlocks(path: string, text: string): Block[] | null {
  if (ODD_LINES.test(text)) return null;
  const lines = text.split(/\r?\n/);
  const units = /\.(?:[cm]?[jt]s|[jt]sx)$/.test(path) ? script(path, text, lines)
    : /\.sql$/.test(path) ? sql(lines)
    : /\.py$/.test(path) ? indented(lines, /^(?:async\s+)?(?:def|class)\s+(\w+)|^([A-Z_][A-Z0-9_]*)\s*[:=]/, /^\s*(?:#|@)/, [0, 4])
    : /\.ya?ml$/.test(path) ? yaml(path, lines)
    : /\.toml$/.test(path) ? sections(lines, indented(lines, /^\[+([\w.-]+)\]+/, /^\s*#/, [0])) : null;
  return units && blocks(lines, units);
}
