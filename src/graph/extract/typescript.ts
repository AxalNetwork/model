/**
 * Facts of TypeScript, TSX, JavaScript and JSX. Uses the compiler's parser and
 * binder on one file at a time, with no library, no module resolution and no
 * emit, so names are scoped exactly as the language scopes them and nothing
 * outside the text is read.
 */
import ts from 'typescript';
import { citations, emptyFacts, Positions, SymbolTable, type FactImport, type FactPage, type FactTarget, type FileFacts, type RouterRef, type FactArgument, type FactRequestSite, type Span, type WrapperMethod } from '../facts.ts';
import type { SymbolKind } from '../contract.ts';
import { HOLE, looksLikeSql, sqlFacts } from './sql.ts';

const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all']);
const OPTIONS: ts.CompilerOptions = {
  noLib: true, noResolve: true, allowJs: true, checkJs: false, types: [], skipLibCheck: true,
  target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve,
};
const EXTENSION: Record<string, string> = { typescript: '.ts', tsx: '.tsx', javascript: '.js', jsx: '.jsx' };
const PATHISH = /^(?:\.{0,2}\/)?(?:[\w@.()[\] -]+\/)*[\w@.()[\] -]+\.(?:ts|tsx|js|jsx|mjs|cjs|mts|py|sql|md|json|jsonc|toml|ya?ml|css|html|sh)$/;

type FunctionLike = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration | ts.ConstructorDeclaration | ts.AccessorDeclaration;
const isFunction = (node: ts.Node | undefined): node is ts.ArrowFunction | ts.FunctionExpression => node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));

/** Looks through parentheses, `as`, `satisfies`, `!` and `Object.freeze(...)`. */
function unwrap(node: ts.Expression | undefined): ts.Expression | undefined {
  let current = node;
  while (current) {
    if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current) || ts.isTypeAssertionExpression(current)) current = current.expression;
    else if (ts.isCallExpression(current) && current.arguments.length === 1 && /^Object\.(freeze|seal)$/.test(current.expression.getText())) current = current.arguments[0];
    else break;
  }
  return current;
}

/** One SQL text as it stands in code, for readers that need more than its tables. It adds nothing to the facts. */
export interface SqlPiece { text: string; /** Index of the symbol around it, or -1. */ by: number; /** What `prepare` or `exec` is called on, as written: `c.env.DB`. Null when the text is only kept in a value here. */ receiver: string | null; /** Where a part of the text is in the file. */ place(start: number, end: number): Span }
/** One read of a member by name: `agent.sponsor_id`, `row['sponsor_id']` or `const { sponsor_id } = row`. */
export interface FieldRead { name: string; by: number; text: string; span: Span; /** It is compared, so the value decides something. */ compared: boolean }
export interface Listener { sql?(piece: SqlPiece): void; fields?: { names: ReadonlySet<string>; found(read: FieldRead): void } }

export function extractTypeScript(text: string, language: string, listener: Listener = {}): FileFacts {
  const facts = emptyFacts();
  const positions = new Positions(text);
  const fileName = `/file${EXTENSION[language] ?? '.ts'}`;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const program = ts.createProgram({
    rootNames: [fileName], options: OPTIONS,
    host: {
      getSourceFile: (name) => (name === fileName ? source : undefined), getDefaultLibFileName: () => '/lib.d.ts', writeFile: () => undefined,
      getCurrentDirectory: () => '/', getCanonicalFileName: (name) => name, useCaseSensitiveFileNames: () => true, getNewLine: () => '\n',
      fileExists: (name) => name === fileName, readFile: () => undefined,
    },
  });
  const checker = program.getTypeChecker();
  const span = (node: ts.Node) => positions.span(node.getStart(source), node.getEnd());
  for (const diagnostic of program.getSyntacticDiagnostics(source).slice(0, 20)) {
    facts.problems.push({ code: 'syntax-error', span: positions.span(diagnostic.start, diagnostic.start + diagnostic.length), detail: `TS${diagnostic.code}` });
  }

  const symbols = new SymbolTable();
  /** Declaration node -> symbol index, for names; function node -> symbol index, for enclosing scope. */
  const declared = new Map<ts.Node, number>();
  const scopes = new Map<ts.Node, number>();
  /** A route that is served by the inline function of an earlier one: the earlier route, then this one. */
  const twins: [number, number][] = [];
  const importOf = new Map<ts.Node, { imp: number; name: string }>();

  const add = (name: string, q: string, kind: SymbolKind, node: ts.Node, exported: boolean, closed = false): number =>
    symbols.add({ name, q, kind, exported, span: span(node), ...(closed ? { closed: true as const } : {}) });
  const isExported = (node: ts.Node): boolean => ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
  const nameOf = (name: ts.PropertyName): string | null => (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isPrivateIdentifier(name) ? name.text : null);

  // --- Pass 1: symbols ---------------------------------------------------

  function classMembers(node: ts.ClassLikeDeclaration, q: string): void {
    for (const member of node.members) {
      if (ts.isMethodDeclaration(member) && !member.body && !(ts.getModifiers(member) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.AbstractKeyword)) continue;
      const name = ts.isConstructorDeclaration(member) ? 'constructor' : member.name ? nameOf(member.name) : null;
      if (name === null || (ts.isConstructorDeclaration(member) && !member.body)) continue;
      const functional = !ts.isPropertyDeclaration(member) || isFunction(unwrap(member.initializer));
      const index = add(name, `${q}.${name}`, functional ? 'method' : 'property', member, false);
      declared.set(member, index);
      scopes.set(member, index);
    }
  }

  function objectMembers(object: ts.ObjectLiteralExpression, q: string): boolean {
    let closed = true;
    for (const property of object.properties) {
      if (ts.isSpreadAssignment(property)) { closed = false; continue; }
      if (!property.name) continue;
      const name = nameOf(property.name);
      if (name === null) { closed = false; continue; }
      if (ts.isMethodDeclaration(property) || ts.isAccessor(property)) {
        const index = add(name, `${q}.${name}`, 'method', property, false);
        declared.set(property, index); scopes.set(property, index);
      } else if (ts.isPropertyAssignment(property)) {
        const value = unwrap(property.initializer);
        if (isFunction(value)) {
          const index = add(name, `${q}.${name}`, 'method', property, false);
          declared.set(property, index); scopes.set(value, index);
        } else if (value && ts.isObjectLiteralExpression(value)) objectMembers(value, `${q}.${name}`);
      }
    }
    return closed;
  }

  function variable(declaration: ts.VariableDeclaration | ts.BindingElement, q: string | null, exported: boolean, moduleLevel: boolean): void {
    if (!ts.isIdentifier(declaration.name)) {
      for (const element of declaration.name.elements) if (ts.isBindingElement(element)) variable(element, q, exported, moduleLevel);
      return;
    }
    const name = declaration.name.text;
    const value = unwrap(declaration.initializer);
    const functional = isFunction(value) && ts.isVariableDeclaration(declaration);
    if (!moduleLevel && !functional) return;
    const full = q ? `${q}.${name}` : name;
    const object = value && ts.isObjectLiteralExpression(value) ? value : null;
    // Reserve the parent first so it precedes its members.
    const index = add(name, full, functional ? 'function' : 'variable', declaration, exported);
    declared.set(declaration, index);
    if (functional) scopes.set(value, index); else if (moduleLevel) scopes.set(declaration, index);
    if (object && moduleLevel && objectMembers(object, full)) symbols.list[index]!.closed = true;
    if (value && ts.isClassExpression(value)) classMembers(value, full);
  }

  function declareIn(node: ts.Node, q: string | null, moduleLevel: boolean): void {
    if (ts.isFunctionDeclaration(node)) {
      const name = node.name?.text ?? 'default';
      const full = q ? `${q}.${name}` : name;
      // An overload signature is part of its implementation, not another function.
      const overload = !node.body && ts.isSourceFile(node.parent) && node.parent.statements.some((other) => ts.isFunctionDeclaration(other) && other.body && other.name?.text === name);
      if (!overload) {
        const index = add(name, full, 'function', node, isExported(node));
        declared.set(node, index); scopes.set(node, index);
      }
      if (node.body) ts.forEachChild(node.body, (child) => declareIn(child, full, false));
      node.parameters.forEach((parameter) => declareIn(parameter, full, false));
      return;
    }
    if (ts.isClassDeclaration(node)) {
      const name = node.name?.text ?? 'default';
      const full = q ? `${q}.${name}` : name;
      if (moduleLevel || node.name) {
        const index = add(name, full, 'class', node, isExported(node), true);
        declared.set(node, index); scopes.set(node, index);
        classMembers(node, full);
      }
      ts.forEachChild(node, (child) => ts.forEachChild(child, (inner) => declareIn(inner, declared.has(child) ? symbols.list[declared.get(child)!]!.q : full, false)));
      return;
    }
    if (moduleLevel && (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node))) {
      const index = add(node.name.text, node.name.text, ts.isInterfaceDeclaration(node) ? 'interface' : ts.isEnumDeclaration(node) ? 'enum' : 'type', node, isExported(node));
      declared.set(node, index); scopes.set(node, index);
      // What a Worker is given: `interface Env`, or the one that `wrangler types` writes.
      const members = ts.isInterfaceDeclaration(node) ? node.members : ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type) ? node.type.members : null;
      if (members && /^(?:Env|Bindings|__BaseEnv_\w+)$/.test(node.name.text)) for (const member of members) if (ts.isPropertySignature(member) && ts.isIdentifier(member.name)) add(member.name.text, `${node.name.text}.${member.name.text}`, 'property', member, false);
      return;
    }
    if (moduleLevel && ts.isModuleDeclaration(node) && ts.isIdentifier(node.name)) {
      const index = add(node.name.text, node.name.text, 'namespace', node, isExported(node));
      declared.set(node, index); scopes.set(node, index);
      return;
    }
    if (ts.isVariableStatement(node) && moduleLevel) {
      for (const declaration of node.declarationList.declarations) variable(declaration, null, isExported(node), true);
    } else if (ts.isVariableDeclaration(node) && !moduleLevel && !declared.has(node)) variable(node, q, false, false);
    else if (moduleLevel && ts.isExportAssignment(node)) {
      const value = unwrap(node.expression);
      if (value && ts.isObjectLiteralExpression(value)) {
        const index = add('default', 'default', 'variable', node, true);
        declared.set(node, index); scopes.set(node, index);
        if (objectMembers(value, 'default')) symbols.list[index]!.closed = true;
      } else if (isFunction(value)) {
        const index = add('default', 'default', 'function', node, true);
        declared.set(node, index); scopes.set(value, index);
      }
    }
    // Descend, carrying the qualified name of the nearest named scope.
    const own = scopes.get(node) ?? (ts.isVariableStatement(node) ? undefined : declared.get(node));
    const next = own === undefined ? q : symbols.list[own]!.q;
    ts.forEachChild(node, (child) => declareIn(child, next, false));
  }
  for (const statement of source.statements) declareIn(statement, null, true);

  // --- Imports and exports ----------------------------------------------

  const addImport = (entry: FactImport): number => { facts.imports.push(entry); return facts.imports.length - 1; };
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const clause = statement.importClause;
      const imp = addImport({ specifier: statement.moduleSpecifier.text, how: clause?.isTypeOnly ? 'type' : 'static', span: span(statement) });
      if (clause?.name) importOf.set(clause, { imp, name: 'default' });
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) importOf.set(bindings, { imp, name: '*' });
      else if (bindings) for (const element of bindings.elements) importOf.set(element, { imp, name: (element.propertyName ?? element.name).text });
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
      const imp = addImport({ specifier: statement.moduleSpecifier.text, how: 'reexport', span: span(statement) });
      if (!statement.exportClause) facts.exports.push({ name: '*', star: imp });
      else if (ts.isNamespaceExport(statement.exportClause)) facts.exports.push({ name: statement.exportClause.name.text, target: { imp, name: '*' } });
      else for (const element of statement.exportClause.elements) facts.exports.push({ name: element.name.text, target: { imp, name: (element.propertyName ?? element.name).text } });
    }
  }

  /** What an identifier means here: a symbol of this file, an import, or null for locals, parameters and globals. */
  function resolve(identifier: ts.Identifier, depth = 0): FactTarget | null {
    if (depth > 6) return null;
    let symbol: ts.Symbol | undefined;
    try {
      symbol = ts.isShorthandPropertyAssignment(identifier.parent) ? checker.getShorthandAssignmentValueSymbol(identifier.parent)
        : ts.isExportSpecifier(identifier.parent) ? checker.getExportSpecifierLocalTargetSymbol(identifier.parent) : checker.getSymbolAtLocation(identifier);
    } catch { return null; }
    for (const declaration of symbol?.declarations ?? []) {
      const imported = importOf.get(declaration);
      if (imported) return { ...imported };
      if (ts.isVariableDeclaration(declaration) && (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const)) {
        const initializer = unwrap(declaration.initializer);
        const imp = moduleValue(initializer);
        if (imp !== null) return { imp, name: '*' };
        if (initializer && ts.isIdentifier(initializer)) {
          const target = resolve(initializer, depth + 1);
          if (target) return target;
        }
      }
      // A plain const destructure of an imported namespace binds the named export.
      if (ts.isBindingElement(declaration) && !declaration.initializer && !declaration.dotDotDotToken &&
        ts.isObjectBindingPattern(declaration.parent) && ts.isVariableDeclaration(declaration.parent.parent) &&
        (ts.getCombinedNodeFlags(declaration.parent.parent) & ts.NodeFlags.Const) && ts.isIdentifier(declaration.name)) {
        const name = nameOf(declaration.propertyName ?? declaration.name);
        const initializer = unwrap(declaration.parent.parent.initializer);
        const imp = moduleValue(initializer);
        if (name !== null && imp !== null) return { imp, name };
        const namespace = initializer && ts.isIdentifier(initializer) ? resolve(initializer, depth + 1) : null;
        if (name !== null && namespace && 'imp' in namespace && namespace.name === '*' && !namespace.members) return { imp: namespace.imp, name };
      }
      const index = declared.get(declaration);
      if (index !== undefined) return { local: index };
    }
    return null;
  }
  const dynamicImports = new Map<ts.Node, number>();
  function moduleValue(value: ts.Expression | undefined): number | null {
    // A bare import still names a dependency, and its result is a promise.
    if (value && ts.isCallExpression(value) && value.expression.kind === ts.SyntaxKind.ImportKeyword) return null;
    return importedModule(value);
  }
  function importedModule(node: ts.Expression | undefined): number | null {
    const value = unwrap(node);
    const call = value && ts.isAwaitExpression(value) ? unwrap(value.expression) : value;
    if (!call || !ts.isCallExpression(call)) return null;
    if (dynamicImports.has(call)) return dynamicImports.get(call)!;
    const byFactory = ts.isCallExpression(call.expression) && /^(?:\w+\.)?createRequire$/.test(call.expression.expression.getText(source));
    const how = byFactory ? 'require' as const : call.expression.kind === ts.SyntaxKind.ImportKeyword ? 'dynamic' as const
      : ts.isIdentifier(call.expression) && call.expression.text === 'require' && !checker.getSymbolAtLocation(call.expression)?.declarations?.some((d) => ts.isParameter(d)) ? 'require' as const : null;
    if (!how) return null;
    const argument = call.arguments[0];
    const text = argument ? evaluate(argument) : null;
    const known = text !== null && !text.includes(HOLE) ? text : null;
    const asPath = known === null && argument ? filePath(argument) : null;
    const literal = known !== null || asPath !== null;
    const index = addImport({ specifier: known ?? asPath, how, span: span(call), ...(asPath !== null ? { asPath: true as const } : {}), ...(literal ? {} : { text: argument?.getText(source).slice(0, 120) ?? '' }) });
    if (!literal) facts.problems.push({ code: 'computed-import', span: span(call), detail: argument?.getText(source).slice(0, 120) ?? '' });
    dynamicImports.set(call, index);
    return index;
  }

  /** The repository path in `pathToFileURL(join(ROOT, 'scripts/x.mjs')).href` or `new URL('../x.ts', import.meta.url)`. */
  function filePath(node: ts.Expression, depth = 0): string | null {
    const value = unwrap(node);
    if (!value || depth > 6) return null;
    if (ts.isPropertyAccessExpression(value) && /^(?:href|pathname)$/.test(value.name.text)) return filePath(value.expression, depth + 1);
    if (ts.isNewExpression(value) && value.expression.getText(source) === 'URL' && value.arguments?.length === 2 && /^import\.meta\.url$/.test(value.arguments[1]!.getText(source))) {
      const text = evaluate(value.arguments[0]!);
      return text && !text.includes(HOLE) ? text.replace(/^(?!\.)/, './') : null;
    }
    if (ts.isIdentifier(value)) {
      const declaration = checker.getSymbolAtLocation(value)?.declarations?.[0];
      return declaration && ts.isVariableDeclaration(declaration) && declaration.initializer ? filePath(declaration.initializer, depth + 1) : null;
    }
    if (!ts.isCallExpression(value)) return null;
    const name = value.expression.getText(source);
    if (/(?:^|\.)(?:pathToFileURL|fileURLToPath|String)$/.test(name) && value.arguments[0]) return filePath(value.arguments[0], depth + 1);
    return joined(value);
  }
  /** `join(ROOT, 'src', 'index.ts')`: the literal tail is a path from some ancestor directory. */
  function joined(node: ts.CallExpression): string | null {
    if (!/^(?:path\.)?(?:join|resolve)$/.test(node.expression.getText(source))) return null;
    const parts = node.arguments.map((argument) => (ts.isStringLiteralLike(argument) ? argument.text : null));
    const text = parts.slice(parts.lastIndexOf(null) + 1).join('/').replace(/\/{2,}/g, '/');
    return parts.length > 1 && text.includes('/') && text.length < 300 && PATHISH.test(text) ? text : null;
  }

  /** Values a loop variable or an inlined parameter has while one expression is evaluated. */
  const bound = new Map<ts.Node, string>();
  const elementsOf = (node: ts.Expression | undefined, depth = 0): ts.Expression[] | null => {
    const value = unwrap(node);
    if (value && ts.isArrayLiteralExpression(value)) return value.elements.some((element) => ts.isSpreadElement(element)) ? null : [...value.elements];
    if (value && ts.isIdentifier(value) && depth < 3) {
      const declaration = checker.getSymbolAtLocation(value)?.declarations?.[0];
      return declaration && ts.isVariableDeclaration(declaration) ? elementsOf(declaration.initializer, depth + 1) : null;
    }
    return null;
  };
  /** For a variable of `for (const [a, b] of [[…], …])` or `[…].forEach((a) => …)`: the loop and this variable's value in each turn. */
  function turns(declaration: ts.Node): { loop: ts.Node; values: (string | null)[] } | null {
    let pattern: ts.Node = declaration;
    const picks: ((value: ts.Expression) => ts.Expression | undefined)[] = [];
    while (ts.isBindingElement(pattern)) {
      const element: ts.BindingElement = pattern;
      const parent = element.parent;
      if (ts.isArrayBindingPattern(parent)) { const at = parent.elements.indexOf(element); picks.unshift((value) => { const list = unwrap(value); return list && ts.isArrayLiteralExpression(list) ? list.elements[at] : undefined; }); }
      else { const name = (element.propertyName ?? element.name).getText(source); picks.unshift((value) => { const object = unwrap(value); return object && ts.isObjectLiteralExpression(object) ? object.properties.flatMap((property) => (ts.isPropertyAssignment(property) && nameOf(property.name) === name ? [property.initializer] : []))[0] : undefined; }); }
      pattern = parent.parent;
    }
    let loop: ts.Node | undefined;
    let list: ts.Expression[] | null = null;
    if (ts.isVariableDeclaration(pattern) && ts.isForOfStatement(pattern.parent.parent)) {
      loop = pattern.parent.parent;
      const over = unwrap((loop as ts.ForOfStatement).expression);
      if (over && ts.isCallExpression(over) && /^Object\.(?:keys|entries)$/.test(over.expression.getText(source)) && over.arguments[0]) {
        const keys = keysOf(over.arguments[0]);
        const first = declaration === pattern || (ts.isBindingElement(declaration) && ts.isArrayBindingPattern(declaration.parent) && declaration.parent.elements[0] === declaration);
        return keys && first ? { loop, values: keys } : null;
      }
      list = elementsOf((loop as ts.ForOfStatement).expression);
    } else if (ts.isParameter(pattern) && isFunction(pattern.parent) && pattern.parent.parameters[0] === pattern && ts.isCallExpression(pattern.parent.parent) && ts.isPropertyAccessExpression(pattern.parent.parent.expression) && pattern.parent.parent.expression.name.text === 'forEach') {
      loop = pattern.parent.parent;
      list = elementsOf(pattern.parent.parent.expression.expression);
    }
    if (!loop || !list || list.length > 64) return null;
    return { loop, values: list.map((element) => { const picked = picks.reduce<ts.Expression | undefined>((value, pick) => value && pick(value), element); return picked ? evaluate(picked) : null; }) };
  }
  function keysOf(node: ts.Expression): string[] | null {
    const value = unwrap(node);
    if (value && ts.isIdentifier(value)) { const declaration = checker.getSymbolAtLocation(value)?.declarations?.[0]; return declaration && ts.isVariableDeclaration(declaration) && declaration.initializer ? keysOf(declaration.initializer) : null; }
    if (!value || !ts.isObjectLiteralExpression(value)) return null;
    const keys = value.properties.map((property) => (property.name ? nameOf(property.name as ts.PropertyName) : null));
    return keys.every((key) => key !== null) ? keys as string[] : null;
  }
  /** Every text an expression can take when it uses the variable of a loop over constants. */
  function evaluateAll(node: ts.Expression): (string | null)[] {
    const loops = new Map<ts.Node, Map<ts.Node, (string | null)[]>>();
    const visit = (inner: ts.Node): void => {
      if (ts.isIdentifier(inner)) {
        const declaration = checker.getSymbolAtLocation(inner)?.declarations?.[0];
        const found = declaration ? turns(declaration) : null;
        if (found) { const list = loops.get(found.loop) ?? new Map<ts.Node, (string | null)[]>(); list.set(declaration!, found.values); loops.set(found.loop, list); }
      }
      ts.forEachChild(inner, visit);
    };
    visit(node);
    let results: (string | null)[] = [];
    const run = (rest: Map<ts.Node, (string | null)[]>[]): void => {
      const [first, ...others] = rest;
      if (!first) { results.push(evaluate(node)); return; }
      const count = [...first.values()][0]!.length;
      for (let i = 0; i < count; i += 1) {
        for (const [declaration, values] of first) { const value = values[i]; if (value != null) bound.set(declaration, value); }
        run(others);
        for (const declaration of first.keys()) bound.delete(declaration);
      }
    };
    run([...loops.values()]);
    if (results.length > 64) results = [null];
    return [...new Set(results)];
  }

  /** The text an expression builds, with `\u0001` for every part only known at run time. Null when nothing is known. */
  /** Which side each condition takes, while every text that an expression can have is tried. */
  let forks: { taken: number[]; at: number } | null = null;
  /** The texts an expression can have, by the conditions in it. Null when there are more than eight, or only one. */
  function variants(node: ts.Expression): string[] | null {
    const found = new Set<string>();
    forks = { taken: [], at: 0 };
    try {
      for (let run = 0; ; run += 1) {
        if (run === 8) return null;
        forks.at = 0;
        found.add(evaluate(node) ?? HOLE);
        forks.taken.length = forks.at;
        while (forks.taken.at(-1) === 1) forks.taken.pop();
        if (!forks.taken.length) break;
        forks.taken[forks.taken.length - 1] = 1;
      }
    } finally { forks = null; }
    return found.size > 1 ? [...found].sort() : null;
  }
  function evaluate(node: ts.Expression, depth = 0): string | null {
    const value = unwrap(node);
    if (!value || depth > 6) return null;
    if (ts.isStringLiteralLike(value)) return value.text;
    if (ts.isTemplateExpression(value)) return value.head.text + value.templateSpans.map((part) => (evaluate(part.expression, depth + 1) ?? HOLE) + part.literal.text).join('');
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = evaluate(value.left, depth + 1);
      const right = evaluate(value.right, depth + 1);
      return left === null && right === null ? null : (left ?? HOLE) + (right ?? HOLE);
    }
    if (ts.isConditionalExpression(value)) {
      const yes = evaluate(value.whenTrue, depth + 1);
      const no = evaluate(value.whenFalse, depth + 1);
      // `cond ? '?a=1' : ''` only ever adds a query string.
      const query = (text: string | null): boolean => text === '' || text?.[0] === '?';
      if (query(yes) && query(no)) return '?';
      if (yes !== null && yes === no) return yes;
      if (!forks) return null;
      const turn = forks.taken[forks.at] ??= 0;
      forks.at += 1;
      return turn === 0 ? yes : no;
    }
    if (ts.isIdentifier(value)) {
      const declaration = checker.getSymbolAtLocation(value)?.declarations?.[0];
      if (declaration && bound.has(declaration)) return bound.get(declaration)!;
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer && (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const)) return evaluate(declaration.initializer, depth + 1);
      return null;
    }
    if (ts.isCallExpression(value) && ts.isIdentifier(value.expression)) {
      const declaration = checker.getSymbolAtLocation(value.expression)?.declarations?.[0];
      const callee = declaration && ts.isVariableDeclaration(declaration) ? unwrap(declaration.initializer) : declaration;
      if (callee && (isFunction(callee) || ts.isFunctionDeclaration(callee)) && callee.body) {
        // Inline a small helper with the arguments of this call.
        const set: ts.Node[] = [];
        callee.parameters.forEach((parameter, i) => { const argument = value.arguments[i]; const text = argument ? evaluate(argument, depth + 1) : parameter.initializer ? evaluate(parameter.initializer, depth + 1) : null; if (ts.isIdentifier(parameter.name) && text !== null && !bound.has(parameter)) { bound.set(parameter, text); set.push(parameter); } });
        try {
        if (!ts.isBlock(callee.body)) return evaluate(callee.body, depth + 1);
        const returns: ts.Expression[] = [];
        const visit = (inner: ts.Node): void => { if (ts.isReturnStatement(inner) && inner.expression) returns.push(inner.expression); else if (!ts.isFunctionLike(inner)) ts.forEachChild(inner, visit); };
        ts.forEachChild(callee.body, visit);
        if (returns.length === 1) return evaluate(returns[0]!, depth + 1);
        const texts = returns.map((inner) => evaluate(inner, depth + 1));
        if (texts.length && texts.every((inner) => inner === '' || inner?.[0] === '?')) return '?';
        } finally { for (const parameter of set) bound.delete(parameter); }
      }
    }
    return null;
  }

  // --- Routers -----------------------------------------------------------

  const routerKeys = new Map<ts.Node, string>();
  function honoRoot(node: ts.Expression | undefined): boolean {
    let current = unwrap(node);
    while (current) {
      if (ts.isNewExpression(current)) return ts.isIdentifier(current.expression) && /^(?:Hono|OpenAPIHono)$/.test(current.expression.text);
      if (!ts.isCallExpression(current)) return false;
      if (ts.isPropertyAccessExpression(current.expression)) { current = unwrap(current.expression.expression); continue; }
      const through = passes(current);
      if (!through) return false;
      current = unwrap(current.arguments[through.index]);
    }
    return false;
  }
  function enclosing(node: ts.Node): number {
    for (let current: ts.Node | undefined = node; current; current = current.parent) {
      const index = scopes.get(current);
      if (index !== undefined) return index;
    }
    return -1;
  }
  function routerRef(node: ts.Expression): RouterRef | null {
    const value = unwrap(node);
    if (!value) return null;
    if (ts.isIdentifier(value)) {
      const symbol = ts.isShorthandPropertyAssignment(value.parent) ? checker.getShorthandAssignmentValueSymbol(value.parent) : checker.getSymbolAtLocation(value);
      const declaration = symbol?.declarations?.[0];
      if (declaration && ts.isVariableDeclaration(declaration) && honoRoot(declaration.initializer)) {
        let key = routerKeys.get(declaration);
        if (key === undefined) {
          const known = declared.get(declaration);
          const outer = enclosing(declaration.parent);
          // Two callbacks can each hold a local `app`; numbering keeps them apart.
          key = symbols.list[known ?? add(value.text, `${outer < 0 ? '' : `${symbols.list[outer]!.q}.`}${value.text}`, 'router', declaration, false)]!.q;
          routerKeys.set(declaration, key);
          facts.routers.push({ key, framework: 'hono', prefix: basePath(declaration.initializer), span: span(declaration) });
          for (let made = unwrap(declaration.initializer); made && ts.isCallExpression(made);) {
            const through = passes(made);
            if (!through) break;
            prepared.push({ key, ...through, at: declaration.getStart(source) });
            made = unwrap(made.arguments[through.index]);
          }
        }
        return { key };
      }
      if (declaration && ts.isParameter(declaration) && declaration.type && /\bHono\b/.test(declaration.type.getText(source))) {
        const owner = scopes.get(declaration.parent);
        return owner === undefined ? null : { param: owner, index: (declaration.parent as FunctionLike).parameters.indexOf(declaration as never) };
      }
      const target = resolve(value);
      if (target) return { target };
      const made = declaration && ts.isVariableDeclaration(declaration) ? unwrap(declaration.initializer) : undefined;
      return made && ts.isCallExpression(made) && ts.isIdentifier(made.expression) ? routerRef(made) : null;
    }
    if (ts.isPropertyAccessExpression(value)) { const target = chain(value); return target ? { target: target.target } : null; }
    if (ts.isCallExpression(value)) {
      if (ts.isIdentifier(value.expression)) { const target = resolve(value.expression); return target ? { target, called: true } : null; }
      if (ts.isPropertyAccessExpression(value.expression)) return routerRef(value.expression.expression);
    }
    return null;
  }
  /** `withGuard(new Hono())`, where a function of this file returns the router it was given. What it registers belongs to that router. */
  const prepared: { key: string; owner: ts.Node; index: number; at: number }[] = [];
  function passes(call: ts.CallExpression): { owner: ts.Node; index: number } | null {
    const declaration = ts.isIdentifier(call.expression) ? checker.getSymbolAtLocation(call.expression)?.declarations?.[0] : undefined;
    const owner = declaration && ts.isVariableDeclaration(declaration) ? unwrap(declaration.initializer) : declaration;
    if (!owner || !(isFunction(owner) || ts.isFunctionDeclaration(owner)) || !owner.body) return null;
    const index = owner.parameters.findIndex((parameter) => parameter.type && /\bHono\b/.test(parameter.type.getText(source)));
    const parameter = owner.parameters[index];
    if (!parameter || !call.arguments[index]) return null;
    const isIt = (node: ts.Expression | undefined): boolean => { const value = unwrap(node); return !!value && ts.isIdentifier(value) && checker.getSymbolAtLocation(value)?.declarations?.[0] === parameter; };
    if (!ts.isBlock(owner.body)) return isIt(owner.body) ? { owner, index } : null;
    const returns: ts.ReturnStatement[] = [];
    const look = (node: ts.Node): void => { if (ts.isReturnStatement(node)) returns.push(node); if (!ts.isFunctionLike(node)) ts.forEachChild(node, look); };
    look(owner.body);
    return returns.length > 0 && returns.every((node) => isIt(node.expression)) ? { owner, index } : null;
  }
  function basePath(node: ts.Expression | undefined): string {
    let found = '';
    const visit = (inner: ts.Node): void => {
      if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression) && inner.expression.name.text === 'basePath' && inner.arguments[0]) found = evaluate(inner.arguments[0]) ?? '';
      if (!ts.isFunctionLike(inner)) ts.forEachChild(inner, visit);
    };
    if (node) visit(node);
    return found;
  }
  /** Whether a receiver is a router, so that `map.get('/x')` or `headers.get(...)` is not taken for a route. */
  function isRouter(node: ts.Expression): RouterRef | null {
    const ref = routerRef(node);
    return ref && !('target' in ref) ? ref : null;
  }

  function mountDescriptors(value: ts.Expression | undefined): void {
    const node = unwrap(value);
    if (!node) return;
    if (ts.isArrayLiteralExpression(node)) { node.elements.forEach((element) => mountDescriptors(element)); return; }
    if (!ts.isObjectLiteralExpression(node)) return;
    const property = (name: string): ts.Expression | undefined => {
      for (const item of node.properties) {
        if (ts.isPropertyAssignment(item) && nameOf(item.name) === name) return item.initializer;
        if (ts.isShorthandPropertyAssignment(item) && item.name.text === name) return item.name;
      }
      return undefined;
    };
    const path = property('path');
    const router = property('router');
    const child = router ? routerRef(router) : null;
    if (!path || !child) return;
    const before = unwrap(property('before'));
    const names = before && ts.isArrayLiteralExpression(before) ? before.elements.flatMap((element) => (ts.isIdentifier(element) ? resolve(element) ?? [] : [])) : [];
    const text = evaluate(path);
    facts.mounts.push({ parent: null, path: text?.includes(HOLE) ? null : text, child, span: span(node), before: names });
  }

  // --- Pass 2: uses ------------------------------------------------------

  /** `a.b.c` rooted at a resolvable name, at `this`, or at a value whose class the file states. `node` is the outermost access. */
  function chain(node: ts.Expression): { target: FactTarget; root: ts.Node; via?: 'type'; byDefault?: true } | null {
    const members: string[] = [];
    let current: ts.Expression = node;
    while (ts.isPropertyAccessExpression(current) || ts.isNonNullExpression(current) || ts.isParenthesizedExpression(current)) {
      if (ts.isPropertyAccessExpression(current)) members.unshift(current.name.text);
      current = current.expression;
    }
    if (current.kind === ts.SyntaxKind.ThisKeyword && members.length) {
      const owner = receiver(current);
      return owner === undefined ? null : { target: { local: owner, members }, root: current };
    }
    if (!ts.isIdentifier(current)) return null;
    if (members.length) {
      const typed = classOf(current);
      if (typed) return { target: { ...typed, members }, root: current, via: 'type' };
    }
    const target = resolve(current);
    if (target) return { target: members.length ? { ...target, members } : target, root: current };
    // `function Panel({ api = channelsApi })`: unless the caller says otherwise, `api` is that object.
    const declaration = checker.getSymbolAtLocation(current)?.declarations?.[0];
    const fallback = members.length && declaration && (ts.isParameter(declaration) || (ts.isBindingElement(declaration) && parameterOf(declaration))) ? unwrap(declaration.initializer) : undefined;
    const usual = fallback && ts.isIdentifier(fallback) && fallback.text !== current.text ? resolve(fallback) : null;
    return usual ? { target: { ...usual, members }, root: current, byDefault: true } : null;
  }
  function parameterOf(node: ts.BindingElement): boolean { let up: ts.Node = node; while (ts.isBindingElement(up) || ts.isObjectBindingPattern(up) || ts.isArrayBindingPattern(up)) up = up.parent; return ts.isParameter(up); }
  /** `HANDLERS[kind]` or `HANDLERS[kind]!`: any of the functions of that object. */
  function anyOf(node: ts.Expression): { target: FactTarget; root: ts.Node; via?: 'type'; byDefault?: true } | null {
    const value = unwrap(node);
    if (!value || !ts.isElementAccessExpression(value)) return null;
    const known = evaluate(value.argumentExpression);
    const owner = chain(value.expression);
    return owner && !owner.byDefault ? { target: { ...owner.target, members: [...(owner.target.members ?? []), known && !known.includes(HOLE) ? known : '*'] }, root: owner.root } : null;
  }
  /** Names in a constant object that stand for something declared elsewhere, with groups one or more levels down. */
  function tableOf(object: ts.ObjectLiteralExpression, prefix = '', depth = 0): [string, FactTarget][] {
    return object.properties.flatMap((property): [string, FactTarget][] => {
      const name = property.name ? nameOf(property.name as ts.PropertyName) : null;
      if (name === null || depth > 2) return [];
      if (ts.isShorthandPropertyAssignment(property)) { const target = resolve(property.name); return target ? [[prefix + name, target]] : []; }
      const value = ts.isPropertyAssignment(property) ? unwrap(property.initializer) : undefined;
      if (value && ts.isObjectLiteralExpression(value)) return tableOf(value, `${prefix}${name}.`, depth + 1);
      const found = value && (ts.isIdentifier(value) || ts.isPropertyAccessExpression(value)) ? chain(value) : null;
      return found && !found.via && !found.byDefault ? [[prefix + name, found.target]] : [];
    });
  }
  /** The class or object literal that `this` means, when the nearest ordinary function is one of its members. */
  function receiver(node: ts.Node): number | undefined {
    let current: ts.Node = node.parent;
    while (!ts.isSourceFile(current) && (ts.isArrowFunction(current) || !(ts.isFunctionLike(current) || ts.isPropertyDeclaration(current)))) current = current.parent;
    const parent = current.parent as ts.Node | undefined;
    if (!parent) return undefined;
    if (ts.isClassLike(parent)) return declared.get(parent) ?? (ts.isVariableDeclaration(parent.parent) ? declared.get(parent.parent) : undefined);
    const literal = ts.isPropertyAssignment(parent) ? parent.parent : parent;
    return ts.isObjectLiteralExpression(literal) && ts.isVariableDeclaration(literal.parent) ? declared.get(literal.parent) : undefined;
  }
  /** `const x = new C()` or `x: C`: the class, as a name in this file. */
  function classOf(identifier: ts.Identifier): FactTarget | null {
    const declaration = checker.getSymbolAtLocation(identifier)?.declarations?.[0];
    if (!declaration || !(ts.isVariableDeclaration(declaration) || ts.isParameter(declaration))) return null;
    if (declaration.type) return ts.isTypeReferenceNode(declaration.type) && ts.isIdentifier(declaration.type.typeName) ? resolve(declaration.type.typeName) : null;
    const value = unwrap(declaration.initializer);
    return value && ts.isNewExpression(value) && ts.isIdentifier(value.expression) ? resolve(value.expression) : null;
  }

  const consumed = new Set<ts.Node>();
  const wrapperParams = new Map<ts.Node, { symbol: number; index: number }>();
  for (const [node, index] of scopes) if (ts.isFunctionLike(node)) node.parameters.forEach((parameter, at) => { if (ts.isIdentifier(parameter.name)) wrapperParams.set(parameter, { symbol: index, index: at }); });

  /** Every use of a name in this file, by the symbol it means. */
  let usesOf: Map<ts.Symbol, ts.Identifier[]> | null = null;
  function sitesOf(name: ts.Identifier): readonly ts.Identifier[] {
    if (!usesOf) {
      usesOf = new Map();
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node)) {
          const symbol = ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
          if (symbol) {
            const uses = usesOf!.get(symbol);
            if (uses) uses.push(node);
            else usesOf!.set(symbol, [node]);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    const symbol = checker.getSymbolAtLocation(name);
    return symbol ? usesOf.get(symbol) ?? [] : [];
  }
  /**
   * Every call of a small helper around a request, such as `write('/settings', 'PUT', body)`. Null when the helper
   * is exported, is passed on as a value, or has no name: then some of its callers cannot be seen from this file.
   */
  function callersOf(helper: ts.Node): ts.CallExpression[] | null {
    const name = ts.isFunctionDeclaration(helper) ? helper.name : ts.isVariableDeclaration(helper.parent) && ts.isIdentifier(helper.parent.name) && (ts.getCombinedNodeFlags(helper.parent) & ts.NodeFlags.Const) ? helper.parent.name : undefined;
    const statement = ts.isFunctionDeclaration(helper) ? helper : helper.parent?.parent?.parent;
    if (!name || !statement || (ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword))) return null;
    const uses = sitesOf(name).filter((use) => use !== name);
    if (!uses.length || uses.length > 60 || !uses.every((use) => ts.isCallExpression(use.parent) && use.parent.expression === use)) return null;
    return uses.map((use) => use.parent as ts.CallExpression);
  }
  /** The request as each caller of its helper makes it. */
  function perCaller(argument: ts.Expression, options: ts.Expression | undefined, node: ts.Node, fixed: string | null): FactRequestSite[] | null {
    let helper: ts.Node = node.parent;
    while (!ts.isSourceFile(helper) && !((isFunction(helper) || ts.isFunctionDeclaration(helper)) && scopes.has(helper))) helper = helper.parent;
    if (ts.isSourceFile(helper)) return null;
    const symbol = scopes.get(helper)!;
    if (!parameterIn(argument, symbol) && !(options && parameterIn(options, symbol))) return null;
    const parameters = (helper as FunctionLike).parameters;
    return callersOf(helper)?.map((call) => {
      const set: ts.Node[] = [];
      const known = parameters.map((parameter, i) => (call.arguments[i] ? evaluate(call.arguments[i]) : parameter.initializer ? evaluate(parameter.initializer) : null));
      parameters.forEach((parameter, i) => { const text = known[i]; if (ts.isIdentifier(parameter.name) && text != null && !bound.has(parameter)) { bound.set(parameter, text); set.push(parameter); } });
      try { return { url: evaluate(argument) ?? HOLE, method: fixed ?? methodOf(options), by: enclosing(call), span: span(call) }; } finally { for (const parameter of set) bound.delete(parameter); }
    }) ?? null;
  }

  /** A conditional that changes only the query cannot change the matching Hono pathname. */
  function queryChoice(condition: ts.Expression | undefined, depth = 0): string | null {
    if (depth > 6) return null;
    if (condition && ts.isIdentifier(condition)) {
      const declaration = checker.getSymbolAtLocation(condition)?.declarations?.[0];
      return declaration && ts.isVariableDeclaration(declaration) && (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const)
        ? queryChoice(unwrap(declaration.initializer), depth + 1) : null;
    }
    if (!condition || !ts.isConditionalExpression(condition)) return null;
    const yes = evaluate(condition.whenTrue)?.split('?', 1)[0];
    const no = evaluate(condition.whenFalse)?.split('?', 1)[0];
    // Relative URLs that begin with //, other origins and paths with holes stay unresolved.
    return yes && yes === no && /^\/(?!\/)[\w~.-]+(?:\/[\w~.-]+)*\/?$/.test(yes) ? yes : null;
  }

  /** A direct throwing guard restricts a later request to a literal list of path segments. */
  function guardedPaths(argument: ts.Expression, call: ts.Node): string[] | null {
    let statement = call;
    while (!ts.isStatement(statement)) statement = statement.parent;
    if (!ts.isReturnStatement(statement) || unwrap(statement.expression) !== call || !ts.isBlock(statement.parent) ||
      !ts.isTemplateExpression(argument)) return null;
    const previous = statement.parent.statements[statement.parent.statements.indexOf(statement as ts.Statement) - 1];
    if (!previous || !ts.isIfStatement(previous) || previous.elseStatement) return null;
    const stops = ts.isBlock(previous.thenStatement) && previous.thenStatement.statements.length === 1
      ? previous.thenStatement.statements[0] : previous.thenStatement;
    const condition = unwrap(previous.expression);
    if (!stops || !ts.isThrowStatement(stops) || !condition || !ts.isPrefixUnaryExpression(condition) || condition.operator !== ts.SyntaxKind.ExclamationToken) return null;
    const check = unwrap(condition.operand);
    if (!check || !ts.isCallExpression(check) || !ts.isPropertyAccessExpression(check.expression) || check.arguments.length !== 1) return null;
    const [arg] = check.arguments;
    if (!arg || !ts.isIdentifier(arg)) return null;
    const parameter = checker.getSymbolAtLocation(arg)?.declarations?.[0];
    if (!parameter || !ts.isParameter(parameter) || bound.has(parameter)) return null;
    const uses = sitesOf(arg).filter((use) => use !== parameter.name && use !== arg &&
      !(use.getStart(source) >= stops.getStart(source) && use.getEnd() <= stops.getEnd()));
    if (!uses.length || !uses.every((use) => ts.isTemplateSpan(use.parent) && use.parent.parent === argument && use.parent.expression === use)) return null;
    let list = unwrap(check.expression.expression);
    const method = check.expression.name.text;
    if (method !== 'includes' && method !== 'has') return null;
    if (list && ts.isIdentifier(list)) {
      const declaration = checker.getSymbolAtLocation(list)?.declarations?.[0];
      if (!declaration || !ts.isVariableDeclaration(declaration) || !(ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const)) return null;
      if (method === 'includes') {
        const frozen = declaration.initializer;
        if (!frozen || !ts.isCallExpression(frozen) || !ts.isPropertyAccessExpression(frozen.expression) ||
          !ts.isIdentifier(frozen.expression.expression) || frozen.expression.expression.text !== 'Object' ||
          checker.getSymbolAtLocation(frozen.expression.expression) || frozen.expression.name.text !== 'freeze' || frozen.arguments.length !== 1) return null;
        list = unwrap(frozen.arguments[0]);
      } else {
        // A Set is mutable. Accept it only if it never leaves the file and every use only tests membership.
        const set = unwrap(declaration.initializer);
        if (isExported(declaration.parent.parent) || !set || !ts.isNewExpression(set) || !ts.isIdentifier(set.expression) ||
          set.expression.text !== 'Set' || checker.getSymbolAtLocation(set.expression) || set.arguments?.length !== 1 ||
          !sitesOf(list).every((use) => use === declaration.name || (ts.isPropertyAccessExpression(use.parent) &&
            use.parent.expression === use && use.parent.name.text === 'has' &&
            ts.isCallExpression(use.parent.parent) && use.parent.parent.expression === use.parent))) return null;
        list = unwrap(set.arguments[0]);
      }
    } else if (method !== 'includes') return null;
    if (!list || !ts.isArrayLiteralExpression(list) || !list.elements.length || list.elements.length > 8) return null;
    const choices = list.elements.map((item) => ts.isStringLiteralLike(item) && /^[\w~-]+$/.test(item.text) ? item.text : null);
    if (choices.some((text) => text === null)) return null;
    const paths = new Set<string>();
    try {
      for (const choice of choices) {
        bound.set(parameter, choice!);
        const text = evaluate(argument);
        if (text === null) return null;
        paths.add(text);
      }
    } finally { bound.delete(parameter); }
    return paths.size > 1 ? [...paths].sort() : null;
  }

  function urlCall(callee: FactTarget | 'fetch', argument: ts.Expression, options: ts.Expression | undefined, node: ts.Node, fixed: string | null = null): void {
    const by = enclosing(node);
    const method = fixed ?? methodOf(options);
    const rest = callee !== 'fetch' && ts.isCallExpression(node) && node.arguments.length > 1 ? { rest: node.arguments.slice(1, 5).map((item): FactArgument => { const text = evaluate(item); return { method: methodOf(item), text: text === null || text.includes(HOLE) ? null : text }; }) } : {};
    // A trailing parameter, `request(`/x${path}`)`, makes the enclosing function a request helper.
    const inner = unwrap(argument);
    const tail = inner && ts.isTemplateExpression(inner) && inner.templateSpans.at(-1)!.literal.text === '' ? unwrap(inner.templateSpans.at(-1)!.expression) : inner && ts.isBinaryExpression(inner) ? unwrap(inner.right) : inner;
    const parameter = tail && ts.isIdentifier(tail) ? checker.getSymbolAtLocation(tail)?.declarations?.[0] : undefined;
    const own = parameter ? wrapperParams.get(parameter) : undefined;
    const url = evaluate(argument) ?? queryChoice(inner);
    if (own) {
      const prefix = url === null ? '' : url.endsWith(HOLE) ? url.slice(0, -1) : url;
      if (!prefix.includes('?')) facts.wrappers.push({ symbol: own.symbol, via: callee, prefix, param: own.index, method: fixed ?? wrapperMethod(options, own.symbol), ...rest });
    }
    if (url !== null && (/^(?:\/|https?:\/\/)/.test(url) || (callee === 'fetch' && !own)) && !(own && (url === HOLE || /^\/?(?:api)?\/?\u0001$/.test(url)))) {
      const options_ = url.includes(HOLE) ? guardedPaths(argument, node) ?? variants(argument) : null;
      const sites = url.includes(HOLE) || method === null ? perCaller(argument, options, node, fixed) : null;
      facts.urlCalls.push({ callee, url, method, by, span: span(node), ...rest, ...(options_ ? { alternatives: options_ } : {}), ...(sites ? { sites } : {}) });
    }
    else if (url === null && callee === 'fetch' && !own) facts.urlCalls.push({ callee, url: HOLE, method, by, span: span(node) });
  }
  /** The parameter of function `symbol` that an expression is, or takes a property of. */
  function parameterIn(expression: ts.Node | undefined, symbol: number): { index: number; whole: boolean; fallback: ts.Expression | undefined } | null {
    let found: ReturnType<typeof parameterIn> = null;
    const look = (node: ts.Node): void => {
      if (found) return;
      if (ts.isIdentifier(node)) {
        let declaration: ts.Node | undefined = (ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node))?.declarations?.[0];
        const element = declaration && ts.isBindingElement(declaration) ? declaration : null;
        if (element) declaration = element.parent.parent;
        if (!declaration || !ts.isParameter(declaration)) return;
        const owner = declaration.parent as ts.Node;
        if (scopes.get(owner) !== symbol) return;
        found = { index: (owner as ts.SignatureDeclaration).parameters.indexOf(declaration), whole: !element && node === expression, fallback: element ? element.initializer : declaration.initializer };
      } else ts.forEachChild(node, look);
    };
    if (expression) look(expression);
    return found;
  }
  /** Where a request helper takes its method from. The caller's body is not its options, so an unclear case stays unknown. */
  function wrapperMethod(options: ts.Expression | undefined, symbol: number): WrapperMethod {
    let value = unwrap(options);
    if (!value) return 'GET';
    if (ts.isIdentifier(value)) {
      const own = parameterIn(value, symbol);
      if (own) return { options: own.index };
      const declaration = checker.getSymbolAtLocation(value)?.declarations?.[0];
      value = declaration && ts.isVariableDeclaration(declaration) ? unwrap(declaration.initializer) : undefined;
    }
    if (!value || !ts.isObjectLiteralExpression(value)) return value ? methodOf(value) : null;
    let from: WrapperMethod = 'GET';
    for (const property of value.properties) {
      if (ts.isSpreadAssignment(property)) {
        // `...(headers ? { headers } : {})` cannot change the method.
        if (methodOverride(property.expression) === undefined) continue;
        const own: ReturnType<typeof parameterIn> = from === 'GET' ? parameterIn(property.expression, symbol) : null;
        from = own ? { options: own.index } : null;
        continue;
      }
      const name = property.name ? optionName(property.name) : null;
      if (name === null) { from = null; continue; }
      if (name !== 'method') continue;
      const text = ts.isPropertyAssignment(property) ? evaluate(property.initializer) : null;
      if (text !== null && !text.includes(HOLE)) { from = text.toUpperCase(); continue; }
      const source = ts.isPropertyAssignment(property) ? unwrap(property.initializer)! : ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
      const own = parameterIn(source, symbol);
      const fallback = own?.fallback ? evaluate(own.fallback) : null;
      from = !own ? null : own.whole ? { param: own.index, fallback: fallback?.toUpperCase() ?? null } : own.fallback && fallback?.toUpperCase() !== 'GET' ? null : { options: own.index };
    }
    return from;
  }
  function methodOf(options: ts.Expression | undefined): string | null {
    let value = unwrap(options);
    if (!value) return 'GET';
    const set: ts.Node[] = [];
    // `request(path, post(body))` or `request(path, send('PUT', body))`: a local helper that only builds the options.
    if (ts.isCallExpression(value) && ts.isIdentifier(value.expression)) {
      const declaration = checker.getSymbolAtLocation(value.expression)?.declarations?.[0];
      const helper = declaration && ts.isVariableDeclaration(declaration) ? unwrap(declaration.initializer) : declaration;
      if (helper && (isFunction(helper) || ts.isFunctionDeclaration(helper)) && helper.body) {
        const only = ts.isBlock(helper.body) ? helper.body.statements.length === 1 && ts.isReturnStatement(helper.body.statements[0]!) ? helper.body.statements[0].expression : undefined : helper.body;
        const call = value;
        value = unwrap(only) ?? value;
        if (value !== call) helper.parameters.forEach((parameter, i) => { const text = call.arguments[i] ? evaluate(call.arguments[i]) : null; if (ts.isIdentifier(parameter.name) && text !== null && !bound.has(parameter)) { bound.set(parameter, text); set.push(parameter); } });
      }
    }
    try { return methodIn(value); } finally { for (const parameter of set) bound.delete(parameter); }
  }
  function optionName(name: ts.PropertyName): string | null {
    if (!ts.isComputedPropertyName(name)) return nameOf(name);
    const key = evaluate(name.expression);
    return key !== null && !key.includes(HOLE) ? key : null;
  }
  /** undefined means every property leaves the method alone. */
  function methodOverride(expression: ts.Expression, depth = 0): string | null | undefined {
    if (depth > 6) return null;
    const value = unwrap(expression)!;
    if (ts.isConditionalExpression(value)) {
      const yes = methodOverride(value.whenTrue, depth + 1);
      const no = methodOverride(value.whenFalse, depth + 1);
      return yes === no ? yes : null;
    }
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      return methodOverride(value.right, depth + 1) === undefined ? undefined : null;
    }
    if (ts.isCallExpression(value) && ts.isIdentifier(value.expression)) {
      // Some option helpers only add headers. Read the actual return shape from a local const.
      const declaration = checker.getSymbolAtLocation(value.expression)?.declarations?.[0];
      if (!declaration || !ts.isVariableDeclaration(declaration) || !(ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const)) return null;
      const helper = unwrap(declaration.initializer);
      if (!helper || !ts.isArrowFunction(helper)) return null;
      const body = helper.body;
      const returns = ts.isBlock(body) ? body.statements.length === 1 && ts.isReturnStatement(body.statements[0]!) ? body.statements[0].expression : undefined : body;
      return returns && methodOverride(returns, depth + 1) === undefined ? undefined : null;
    }
    if (!ts.isObjectLiteralExpression(value)) return null;
    let method: string | null | undefined;
    for (const property of value.properties) {
      if (ts.isSpreadAssignment(property)) {
        const override = methodOverride(property.expression, depth + 1);
        if (override !== undefined) method = override;
        continue;
      }
      const name = property.name ? optionName(property.name) : null;
      if (name === null) { method = null; continue; }
      if (name !== 'method') continue;
      const short = ts.isShorthandPropertyAssignment(property) ? checker.getShorthandAssignmentValueSymbol(property)?.declarations?.[0] : undefined;
      const text = ts.isPropertyAssignment(property) ? evaluate(property.initializer) : short ? bound.get(short) ?? null : null;
      method = text && !text.includes(HOLE) ? text.toUpperCase() : null;
    }
    return method;
  }
  function methodIn(value: ts.Expression): string | null {
    const override = methodOverride(value);
    return override === undefined ? 'GET' : override;
  }

  function tool(object: ts.ObjectLiteralExpression): void {
    const keys = new Set(object.properties.map((property) => (property.name ? nameOf(property.name as ts.PropertyName) : null)));
    if (!(keys.has('name') && (keys.has('inputSchema') || keys.has('input_schema')) && (ts.isArrayLiteralExpression(object.parent) || keys.has('run') || keys.has('access') || keys.has('requiredScope') || keys.has('execute') || keys.has('handler')))) return;
    const property = object.properties.find((item) => item.name && nameOf(item.name as ts.PropertyName) === 'name');
    const name = property && ts.isPropertyAssignment(property) ? evaluate(property.initializer) : null;
    if (!name || name.includes(HOLE)) return;
    const container = enclosing(object);
    const index = add(name, `tool:${name}`, 'tool', object, false);
    scopes.set(object, index);
    const requires: string[] = [];
    for (const item of object.properties) {
      if (!ts.isPropertyAssignment(item)) continue;
      const key = nameOf(item.name);
      const text = key === 'requiredScope' || key === 'access' || key === 'entitlement' ? evaluate(item.initializer) : null;
      const known = text !== null && !text.includes(HOLE) ? text : '?';
      if (key === 'requiredScope') requires.push(`scope:${known}`);
      else if (key === 'access') requires.push(`access:${known}`);
      else if (key === 'entitlement') requires.push(`plan:${known}`);
      else if (item.initializer.kind === ts.SyntaxKind.TrueKeyword && (key === 'company' || key === 'requiresConnection' || key === 'outsideOnly')) requires.push(`grant:${key === 'company' ? 'company' : key === 'outsideOnly' ? 'outside-binding' : 'connection'}`);
    }
    facts.tools.push({ symbol: index, container, ...(requires.length ? { requires } : {}) });
  }
  /** Tools of a remote server that the code may call: `read_tools: ['a', 'b']`, or a constant list of tool names. */
  function toolList(value: ts.Expression, access: string | null): void {
    for (const element of elementsOf(value) ?? []) {
      if (!ts.isStringLiteralLike(element)) continue;
      const container = enclosing(element);
      facts.tools.push({ symbol: add(element.text, `tool:${element.text}`, 'tool', element, false), container, ...(access ? { requires: [`access:${access}`] } : {}) });
    }
  }

  /** Collects string pieces joined by `+`, remembering where each piece starts. */
  function sqlText(node: ts.Expression): { text: string; map: [number, number][] } | null {
    let text = '';
    const map: [number, number][] = [];
    const put = (value: string, at: number): void => { map.push([text.length, at]); text += value; };
    const visit = (inner: ts.Expression): void => {
      const value = unwrap(inner)!;
      if (ts.isStringLiteralLike(value)) put(value.getText(source).slice(1, -1), value.getStart(source) + 1);
      else if (ts.isTemplateExpression(value)) {
        put(value.head.getText(source).slice(1, -2), value.head.getStart(source) + 1);
        for (const part of value.templateSpans) {
          put(evaluate(part.expression)?.match(/^\w+$/)?.[0] ?? HOLE, part.expression.getStart(source));
          const raw = part.literal.getText(source);
          put(raw.slice(1, raw.endsWith('`') ? -1 : -2), part.literal.getStart(source) + 1);
        }
      } else if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken) { visit(value.left); visit(value.right); }
      else put(HOLE, value.getStart(source));
    };
    visit(node);
    return { text, map };
  }
  /** What `prepare` or `exec` is called on, by the constant that holds the text. */
  let runners: Map<ts.Symbol, Set<string>> | null = null;
  const written = (call: ts.Node): string | null => (ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && /^(?:prepare|exec)$/.test(call.expression.name.text) ? call.expression.expression.getText(source).replace(/\s+/g, '').slice(0, 80) : null);
  /** Follows `a ? 'SELECT …' : 'SELECT …'` and `const text = 'SELECT …'` to the one binding that runs it. Two bindings give none. */
  function runsOn(node: ts.Expression): string | null {
    let from: ts.Node = node;
    let parent = node.parent;
    while (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || (ts.isConditionalExpression(parent) && parent.condition !== from)) { from = parent; parent = parent.parent; }
    const direct = written(parent);
    if (direct !== null) return (parent as ts.CallExpression).arguments[0] === from ? direct : null;
    if (!ts.isVariableDeclaration(parent) || !ts.isIdentifier(parent.name) || !(ts.getCombinedNodeFlags(parent) & ts.NodeFlags.Const)) return null;
    if (!runners) {
      const found = new Map<ts.Symbol, Set<string>>();
      const visit = (one: ts.Node): void => {
        const on = written(one);
        const first = on === null ? undefined : unwrap((one as ts.CallExpression).arguments[0]);
        const symbol = first && ts.isIdentifier(first) ? checker.getSymbolAtLocation(first) : undefined;
        if (symbol) found.set(symbol, (found.get(symbol) ?? new Set()).add(on!));
        ts.forEachChild(one, visit);
      };
      visit(source);
      runners = found;
    }
    const symbol = checker.getSymbolAtLocation(parent.name);
    const on = symbol ? runners.get(symbol) : undefined;
    const names = new Set([...(on ?? [])].map((text) => text.slice(text.lastIndexOf('.') + 1)));
    return names.size === 1 ? [...on!].sort()[0]! : null;
  }
  function sql(node: ts.Expression): void {
    const piece = sqlText(node);
    if (!piece || !looksLikeSql(piece.text)) return;
    const at = (offset: number): number => { let best = piece.map[0]!; for (const entry of piece.map) if (entry[0] <= offset) best = entry; return Math.min(best[1] + offset - best[0], node.getEnd()); };
    const by = enclosing(node);
    if (listener.sql) {
      listener.sql({ text: piece.text, by, receiver: runsOn(node), place: (start, end) => positions.span(at(start), Math.max(at(start) + 1, Math.min(at(end - 1) + 1, node.getEnd()))) });
    }
    const seen = new Set<string>();
    for (const fact of sqlFacts(piece.text)) {
      const key = `${fact.op}:${fact.object}:${fact.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      facts.sql.push({ op: fact.op, object: fact.object, name: fact.name, by, span: positions.span(at(fact.start), Math.max(at(fact.start) + 1, Math.min(at(fact.end), node.getEnd()))), ...(fact.note ? { note: fact.note } : fact.table ? { note: `on ${fact.table}` } : {}), ...(fact.keys && fact.name && !/[^\w]/.test(fact.name) ? { keys: fact.keys.map(({ start, end, ...key }) => ({ ...key, span: positions.span(at(start), Math.max(at(start) + 1, Math.min(at(end), node.getEnd()))) })) } : {}) });
    }
  }

  const isDeclarationName = (node: ts.Identifier): boolean => {
    const parent = node.parent as ts.Node & { name?: ts.Node; propertyName?: ts.Node; label?: ts.Node };
    if (ts.isPropertyAccessExpression(parent)) return parent.name === node;
    if (ts.isShorthandPropertyAssignment(parent)) return false;
    if (ts.isExportSpecifier(parent)) return true;
    if (ts.isQualifiedName(parent)) return parent.right === node;
    if (ts.isJsxAttribute(parent) || ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent) || ts.isMetaProperty(parent)) return true;
    return parent.name === node || parent.propertyName === node || parent.label === node;
  };

  function field(node: ts.Node): void {
    const wanted = listener.fields!;
    const name = ts.isPropertyAccessExpression(node) ? node.name.text : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text
      : ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) ? (node.propertyName ?? node.name).getText(source) : null;
    if (name === null || !wanted.names.has(name)) return;
    let parent = node.parent;
    while (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent) || (ts.isCallExpression(parent) && parent.arguments.length === 1)) parent = parent.parent;
    const compared = ts.isBinaryExpression(parent) && /^(?:[!=]==?|[<>]=?)$/.test(parent.operatorToken.getText(source));
    wanted.found({ name, by: enclosing(node), text: (compared ? parent : node).getText(source).replace(/\s+/g, ' ').slice(0, 160), span: span(node), compared });
  }

  function visit(node: ts.Node): void {
    if (listener.fields) field(node);
    if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) return;
    if (ts.isObjectLiteralExpression(node)) tool(node);
    if (ts.isPropertyAssignment(node) || (ts.isVariableDeclaration(node) && node.initializer)) {
      const name = ts.isIdentifier(node.name) ? node.name.text : '';
      const access = /^(read|write|setup)_tools$/.exec(name)?.[1];
      if (access && ts.isPropertyAssignment(node)) toolList(node.initializer, access);
      else if (/(?:^|_)TOOL_NAMES$/.test(name)) toolList(node.initializer!, null);
      const own = ts.isVariableDeclaration(node) ? declared.get(node) : undefined;
      const list = own !== undefined && symbols.list[own]!.kind === 'variable' ? elementsOf(node.initializer) : null;
      const exported = own !== undefined && symbols.list[own]!.exported;
      const keys = exported && !list ? keysOf(node.initializer!) : null;
      if (keys?.length && keys.length <= 64) facts.lists.push({ symbol: own!, values: keys });
      const object = own !== undefined && ts.isVariableDeclaration(node) ? unwrap(node.initializer) : undefined;
      const entries = object && ts.isObjectLiteralExpression(object) ? tableOf(object) : [];
      if (entries.length && entries.length <= 200) facts.tables.push({ symbol: own!, entries });
      if (list?.length && list.length <= 500 && list.every((element) => ts.isStringLiteralLike(element) && (element.text.startsWith('/') || (exported && list.length <= 64)))) facts.lists.push({ symbol: own!, values: list.map((element) => (element as ts.StringLiteral).text) });
    }
    if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken))
      && !(ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken)) {
      sql(node);
    }
    if (ts.isStringLiteralLike(node) && node.text.length < 300 && PATHISH.test(node.text)) facts.paths.push({ text: node.text, by: enclosing(node), span: span(node) });

    if (ts.isCallExpression(node)) call(node);
    else if (ts.isNewExpression(node)) {
      const target = chain(node.expression);
      if (target) { consumed.add(target.root); facts.uses.push({ kind: 'calls', by: enclosing(node), target: target.target, label: node.expression.getText(source), span: span(node) }); }
      if (ts.isIdentifier(node.expression) && node.expression.text === 'EventSource' && node.arguments?.[0]) urlCall('fetch', node.arguments[0], undefined, node);
    } else if (ts.isJsxOpeningLikeElement(node)) {
      const target = ts.isIdentifier(node.tagName) && /^[a-z]/.test(node.tagName.text) ? null : chain(node.tagName as ts.Expression);
      if (target) { consumed.add(target.root); facts.uses.push({ kind: 'calls', by: enclosing(node), target: target.target, label: `<${node.tagName.getText(source)}>`, span: span(node.tagName) }); }
      if (ts.isIdentifier(node.tagName)) consumed.add(node.tagName);
      if (ts.isIdentifier(node.tagName) && node.tagName.text === 'Route') page(node);
    } else if (ts.isJsxClosingElement(node)) return;
    else if (ts.isHeritageClause(node)) {
      for (const type of node.types) {
        const target = chain(type.expression);
        if (target) { consumed.add(target.root); facts.uses.push({ kind: 'extends', by: enclosing(node), target: target.target, label: type.expression.getText(source), span: span(type) }); }
      }
    } else if (ts.isPropertyAccessExpression(node) && /^[A-Z][A-Z0-9_]+$/.test(node.name.text)) {
      const receiver = node.expression.getText(source);
      if (/(?:^|\.)env\)?$/.test(receiver) && receiver !== 'process.env' && receiver !== 'import.meta.env') facts.env.push({ name: node.name.text, by: enclosing(node), span: span(node) });
    } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && ts.isVariableDeclaration(node.parent.parent)) {
      const name = (node.propertyName ?? node.name).getText(source);
      if (/^[A-Z][A-Z0-9_]+$/.test(name) && /(?:^|\.)env$/.test(node.parent.parent.initializer?.getText(source) ?? '')) facts.env.push({ name, by: enclosing(node), span: span(node) });
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (honoRoot(node.initializer)) routerRef(node.name);
      const own = declared.get(node);
      const made = unwrap(node.initializer);
      if (own !== undefined && symbols.list[own]!.kind === 'variable' && made && ts.isCallExpression(made) && ts.isIdentifier(made.expression)) { const target = resolve(made.expression); if (target) facts.made.push({ symbol: own, target }); }
      if (node.name.text === 'mount' && ts.isVariableStatement(node.parent.parent) && isExported(node.parent.parent)) mountDescriptors(node.initializer);
    } else if (ts.isReturnStatement(node) && node.expression) {
      const ref = routerRef(node.expression);
      const router = ref && 'key' in ref ? facts.routers.find((candidate) => candidate.key === ref.key) : undefined;
      const by = enclosing(node);
      if (router && by >= 0) router.factory = by;
    } else if (ts.isIdentifier(node) && !consumed.has(node) && !isDeclarationName(node)) {
      const target = resolve(node);
      if (target) {
        let outer: ts.Expression = node;
        const members: string[] = [];
        while (ts.isPropertyAccessExpression(outer.parent) && outer.parent.expression === outer) { outer = outer.parent; members.push((outer as ts.PropertyAccessExpression).name.text); }
        facts.uses.push({ kind: 'references', by: enclosing(node), target: members.length ? { ...target, members } : target, label: outer.getText(source).slice(0, 120), span: span(outer) });
      }
    }
    ts.forEachChild(node, visit);
  }

  function call(node: ts.CallExpression): void {
    const callee = node.expression;
    importedModule(node);
    if (callee.kind === ts.SyntaxKind.ImportKeyword) return;
    const access = ts.isPropertyAccessExpression(callee) ? callee : null;

    if (access && access.name.text === 'glob' && access.expression.getText(source) === 'import.meta') {
      const patterns = node.arguments[0] && ts.isArrayLiteralExpression(node.arguments[0]) ? [...node.arguments[0].elements] : node.arguments.slice(0, 1);
      for (const pattern of patterns) { const text = evaluate(pattern); if (text && !text.includes(HOLE)) addImport({ specifier: text, how: 'glob', span: span(node) }); }
      return;
    }
    const tail = joined(node);
    if (tail) facts.paths.push({ text: tail, by: enclosing(node), span: span(node) });
    // Hono: `router.get('/path', ...handlers)`, `.on(methods, path, ...)`, `.use(path?, ...)`, `.route(path, child)`.
    if (access && (VERBS.has(access.name.text) || access.name.text === 'on' || access.name.text === 'use' || access.name.text === 'route')) {
      const router = isRouter(access.expression);
      if (router) { route(node, access, router); }
    }
    // Requests: the platform's fetch, XMLHttpRequest.open, or a function given a URL-like string.
    const first = node.arguments[0];
    const target = chain(callee) ?? anyOf(callee);
    if (first) {
      if (ts.isIdentifier(callee) && callee.text === 'fetch' && !target) urlCall('fetch', first, node.arguments[1], node);
      else if (access && access.name.text === 'fetch' && /^(?:window|globalThis|self)$/.test(access.expression.getText(source))) urlCall('fetch', first, node.arguments[1], node);
      else if (access && access.name.text === 'open' && node.arguments.length >= 2 && ts.isStringLiteralLike(first) && /^(?:GET|POST|PUT|PATCH|DELETE)$/.test(first.text)) urlCall('fetch', node.arguments[1]!, undefined, node, first.text);
      else if (target) urlCall(target.target, first, node.arguments[1], node);
    }
    if (target) {
      consumed.add(target.root);
      facts.uses.push({ kind: 'calls', by: enclosing(node), target: target.target, label: callee.getText(source).slice(0, 120), span: span(node), ...(target.via ? { via: target.via } : {}), ...(target.byDefault ? { byDefault: true as const } : {}) });
    } else facts.dynamicCalls += 1;
  }

  /** `for (const p of PREFIXES) app.use(`${p}/*`, …)` where another file holds the list. */
  function overList(node: ts.Expression): { list: FactTarget; prefix: string; suffix: string } | null {
    const value = unwrap(node)!;
    const simple = ts.isTemplateExpression(value) && value.templateSpans.length === 1 ? value : null;
    const name = simple ? unwrap(simple.templateSpans[0]!.expression) : value;
    if (!name || !ts.isIdentifier(name)) return null;
    const declaration = checker.getSymbolAtLocation(name)?.declarations?.[0];
    if (!declaration || !ts.isVariableDeclaration(declaration) || !ts.isForOfStatement(declaration.parent.parent)) return null;
    const whole = unwrap(declaration.parent.parent.expression);
    // `Object.keys(TABLE)`: the list of an object is its keys.
    const over = whole && ts.isCallExpression(whole) && whole.expression.getText(source) === 'Object.keys' ? unwrap(whole.arguments[0]) : whole;
    const list = over ? chain(over) : null;
    return list ? { list: list.target, prefix: simple?.head.text ?? '', suffix: simple?.templateSpans[0]!.literal.text ?? '' } : null;
  }

  const attribute = (node: ts.JsxOpeningLikeElement, name: string): ts.Expression | true | null => {
    for (const property of node.attributes.properties) {
      if (!ts.isJsxAttribute(property) || property.name.getText(source) !== name) continue;
      const value = property.initializer;
      return value === undefined ? true : ts.isJsxExpression(value) ? value.expression ?? null : value as ts.Expression;
    }
    return null;
  };
  /** The path of a `<Route>` as written, `/` for an index and null when it is computed or absent. */
  const routePath = (node: ts.JsxOpeningLikeElement): (string | null)[] => {
    const value = attribute(node, 'path');
    if (value === null || value === true) return attribute(node, 'index') ? [''] : [null];
    return evaluateAll(value).map((text) => (text === null || text.includes(HOLE) ? null : text));
  };
  /** `<Route path element>` of React Router: a page, what it renders, and the checks written around that. */
  function page(node: ts.JsxOpeningLikeElement): void {
    if (!facts.imports.some((entry) => /^react-router(?:-dom)?$/.test(entry.specifier ?? ''))) return;
    const element = attribute(node, 'element');
    if (element === null || element === true) return;
    let prefixes: string[] = [''];
    let above: ts.Node = ts.isJsxOpeningElement(node) ? node.parent.parent : node.parent;
    for (; above; above = above.parent) if (ts.isJsxElement(above) && above.openingElement.tagName.getText(source) === 'Route' && above.openingElement !== node && !prefixes[0]!.startsWith('/')) {
      // A layout route has no path of its own and adds nothing.
      const own = attribute(above.openingElement, 'path') === null ? [''] : routePath(above.openingElement).map((path) => path ?? '?');
      prefixes = own.flatMap((path) => prefixes.map((rest) => [path.replace(/\/$/, ''), rest].filter(Boolean).join('/')));
    }
    const components: FactPage['components'] = [];
    const requires = new Set<string>();
    const look = (inner: ts.Node): void => {
      if (ts.isJsxOpeningLikeElement(inner) && !(ts.isIdentifier(inner.tagName) && /^[a-z]/.test(inner.tagName.text))) {
        const target = lazyModule(inner.tagName) ?? chain(inner.tagName as ts.Expression)?.target;
        if (target) components.push({ target, label: `<${inner.tagName.getText(source)}>`, span: span(inner.tagName) });
      }
      if (ts.isCallExpression(inner) && ts.isIdentifier(inner.expression) && inner.arguments.some((argument) => holdsJsx(argument))) {
        requires.add(`ui-check:${inner.expression.text}`);
        const roles = inner.arguments.filter((argument) => !holdsJsx(argument));
        for (const argument of roles) {
          const names = elementsOf(argument)?.map((role) => evaluate(role) ?? '');
          if (names?.length && names.every((name) => /^[\w-]+$/.test(name))) for (const name of names) requires.add(`ui-role:${name}`);
          else if (inner.expression.text === 'guard' || names) requires.add('ui-role:?');
        }
      }
      ts.forEachChild(inner, look);
    };
    look(element);
    for (const path of routePath(node)) for (const prefix of prefixes) {
      const full = path === null ? null : path.startsWith('/') ? path : [prefix, path].filter(Boolean).join('/') || '/';
      const shown = full === '*' ? '*' : full === null ? `? ${node.getText(source).slice(0, 60).replace(/\s+/g, ' ')}` : full.startsWith('/') ? full : `*/${full}`;
      const symbol = symbols.add({ name: shown, q: `page:${shown}`, kind: 'page', exported: false, span: span(node) });
      facts.pages.push({ symbol, components, requires: [...requires] });
    }
  }
  /** `const Page = lazy(() => import('./Page'))`: the page is the default export of that module. */
  function lazyModule(tag: ts.Node): FactTarget | null {
    const declaration = ts.isIdentifier(tag) ? checker.getSymbolAtLocation(tag)?.declarations?.[0] : undefined;
    const made = declaration && ts.isVariableDeclaration(declaration) ? unwrap(declaration.initializer) : undefined;
    if (!made || !ts.isCallExpression(made) || !/^(?:React\.)?lazy$/.test(made.expression.getText(source)) || !made.arguments[0]) return null;
    const load = unwrap(made.arguments[0])!;
    const body = ts.isArrowFunction(load) && !ts.isBlock(load.body) ? unwrap(load.body)! : null;
    const imp = body && ts.isCallExpression(body) ? importedModule(body) : null;
    return imp === null ? null : { imp, name: 'default' };
  }
  function holdsJsx(node: ts.Node): boolean { return ts.isJsxOpeningLikeElement(node) || ts.isJsxFragment(node) || (ts.forEachChild(node, (inner) => holdsJsx(inner) || undefined) ?? false); }

  function route(node: ts.CallExpression, access: ts.PropertyAccessExpression, router: RouterRef): void {
    const verb = access.name.text;
    const args = [...node.arguments];
    const nameSpan = positions.span(access.name.getStart(source), node.getEnd());
    if (verb === 'route') {
      const child = args[1] ? routerRef(args[1]) : null;
      if (args.length === 2) for (const path of evaluateAll(args[0]!)) facts.mounts.push({ parent: router, path: path?.includes(HOLE) ? null : path, child: child ?? { key: `?${args[1]!.getText(source).slice(0, 60)}` }, span: nameSpan });
      return;
    }
    let methods = [verb.toUpperCase()];
    if (verb === 'on') {
      const list = unwrap(args.shift());
      methods = (elementsOf(list) ?? (list ? [list] : [])).map((element) => evaluate(element) ?? HOLE);
    }
    const pathNode = args[0];
    const known = pathNode ? evaluate(pathNode) : null;
    const functional = pathNode !== undefined && (isFunction(unwrap(pathNode)) || (verb === 'use' && known === null && args.length === 1));
    const several = verb === 'on' ? elementsOf(pathNode) : null;
    const texts = functional ? ['*'] : several ? several.map((element) => evaluate(element)) : pathNode ? evaluateAll(pathNode) : [null];
    const paths = [...new Set(texts.map((text) => (text === null || text.includes(HOLE) ? null : text)))];
    const rest = functional ? args : args.slice(1);
    const handlers = rest.flatMap((argument) => {
      const value = unwrap(argument)!;
      const found = ts.isCallExpression(value) ? chain(value.expression) : chain(value);
      return found ? [found.target] : [];
    });
    if (verb === 'use') {
      const inline = rest.map((argument) => unwrap(argument)!).filter((argument) => isFunction(argument) && !scopes.has(argument));
      for (const handler of inline) {
        const shown = paths.length === 1 ? paths[0] ?? '?' : '?';
        const index = symbols.add({ name: `use ${shown}`, q: `use:${shown}`, kind: 'middleware', exported: false, span: nameSpan });
        scopes.set(handler, index);
        handlers.push({ local: index });
      }
      const over = paths.length === 1 && paths[0] === null && pathNode ? overList(pathNode) : null;
      for (const path of paths) facts.mounts.push({ parent: router, path, child: { key: '' }, span: nameSpan, before: handlers, middleware: true, text: rest.map((argument) => (isFunction(unwrap(argument)) ? 'inline function' : argument.getText(source).replace(/\s+/g, ' '))).join(', ').slice(0, 120), ...(over ? { over } : {}) });
      return;
    }
    const over = paths.length === 1 && paths[0] === null && pathNode ? overList(pathNode) : null;
    for (const method of methods) for (const path of paths) {
      const shown = method === HOLE ? '?' : method;
      const label = `${shown} ${path ?? (pathNode?.getText(source).slice(0, 80) ?? '?')}`;
      const index = symbols.add({ name: label, q: `route:${label}`, kind: 'route', exported: false, span: nameSpan });
      facts.routes.push({ router, method: shown, path, symbol: index, handlers, span: nameSpan, ...(over ? { over } : {}) });
      // `safe(async (c) => …)` and `write(save)`: what is handed to a wrapper belongs to this route too.
      for (const handler of rest.map((argument) => unwrap(argument)!).filter((argument) => isFunction(argument) || ts.isCallExpression(argument))) {
        const first = scopes.get(handler);
        if (first === undefined) scopes.set(handler, index); else if (symbols.list[first]?.kind === 'route') twins.push([first, index]);
      }
    }
  }

  visit(source);

  // One function serves several routes when a loop or a list registers it. Each of them does all that the function does.
  for (const [first, twin] of twins) {
    const copies = <T extends { by: number }>(list: T[]): void => { list.push(...list.filter((entry) => entry.by === first).map((entry) => ({ ...entry, by: twin }))); };
    copies(facts.uses); copies(facts.sql); copies(facts.env); copies(facts.urlCalls); copies(facts.paths);
  }

  // Each router that went through such a function has a copy of what the function registers, from the place where it was made.
  for (const { key, owner, index, at } of prepared) {
    const symbol = scopes.get(owner);
    const mine = (router: RouterRef | null): boolean => router !== null && 'param' in router && router.param === symbol && router.index === index;
    facts.routes.push(...facts.routes.filter((entry) => mine(entry.router)).map((entry) => ({ ...entry, router: { key }, at })));
    facts.mounts.push(...facts.mounts.filter((entry) => mine(entry.parent)).map((entry) => ({ ...entry, parent: { key }, at })));
  }

  // Exports that depend on resolved names.
  const defaults = new Set<number>();
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        const local = element.propertyName ?? element.name;
        const target = ts.isIdentifier(local) ? resolve(local) : null;
        if (target) facts.exports.push({ name: element.name.text, target });
      }
    } else if (ts.isExportAssignment(statement)) {
      const value = unwrap(statement.expression)!;
      const own = declared.get(statement);
      const calling = ts.isCallExpression(value);
      const found = chain(calling ? value.expression : value);
      if (own !== undefined) facts.exports.push({ name: 'default', target: { local: own } });
      else if (found) facts.exports.push({ name: 'default', target: found.target, ...(calling ? { called: true as const } : {}) });
    } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && isExported(statement)) {
      const index = declared.get(statement);
      const isDefault = (ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword);
      if (isDefault && index !== undefined) defaults.add(index);
      if (index !== undefined) facts.exports.push({ name: isDefault ? 'default' : statement.name!.text, target: { local: index } });
    }
  }
  symbols.list.forEach((symbol, index) => {
    if (symbol.exported && !symbol.q.includes('.') && !defaults.has(index) && !facts.exports.some((entry) => entry.name === symbol.name)) facts.exports.push({ name: symbol.name, target: { local: index } });
  });

  // Decision ids are read from comments only: in strings they are SVG path commands.
  const cited = new Set<string>();
  const inComment = (at: number): boolean => {
    let node: ts.Node = source;
    for (;;) {
      const child: ts.Node | undefined = ts.forEachChild(node, (inner) => (inner.pos <= at && at < inner.end ? inner : undefined));
      if (!child) break;
      node = child;
      if (at < node.getStart(source)) return true;
    }
    // Between the children of a node there are only punctuation and comments; inside a leaf there is its text.
    return !(ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isRegularExpressionLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) || ts.isNumericLiteral(node) || ts.isBigIntLiteral(node));
  };
  for (const match of text.matchAll(/\bD[1-9]\d{1,4}\b/g)) if (!cited.has(match[0]) && inComment(match.index)) citations(match[0], match.index, positions, facts.cites, cited);

  facts.symbols = symbols.list;
  return facts;
}
