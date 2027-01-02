/** A source-only recheck of two reviewed StudioOS contracts. Never imports or runs product code. */
import ts from 'typescript';
import { AxalError, compileSchema, digestOf } from '#shared';
import { checkReadResult, replaySchema, type DatabaseRule, type GraphQueries } from '../../graph/index.ts';
import { ReadOnlyGit, SOURCE_REF_SCHEMA, gitBlobId, isFullSha, type SourceRef } from '../../mirror/index.ts';

const FINANCIALS = 'cloudflare-worker/src/routes/financials.ts';
const DECK = 'cloudflare-worker/src/services/decks/axalSpinoutDemoDay.ts';
const BILLING = 'cloudflare-worker/src/routes/billing.ts';
const CHECKOUT = 'cloudflare-worker/src/routes/billing_checkout.ts';
const PINNED_PATHS = [FINANCIALS, DECK, BILLING, CHECKOUT];
const SEED: DatabaseRule = { database: 'declared', bindings: [], migrations: 'fixture', baseline: null, statedIn: 'bootstrap file' };
export const DECK_CONTRACT_CHECKS = [
  'Compare direct deck generation and autofill against synthetic saved models.',
  'Test the current declaration and a legacy shape that retains both input and computed columns.',
  'Keep an absent row, a query error, malformed JSON, a missing computation and a valid zero distinct.',
  'Check the rendered field and its provenance separately for assumptions and computed results.',
] as const;
export const PREVIEW_CONTRACT_CHECKS = [
  'Compare request-field mapping, line attribution, taxes, discounts and currency with fixture responses.',
  'Use the same proration timestamp at preview and update. Assert zero payment effects during preview.',
  'Keep an unavailable amount distinct from zero and from a charged amount.',
] as const;

interface Endpoint { method: string; path: string }
interface StripeMetadata {
  provider: 'stripe'; operation: 'invoice-preview'; effectiveVersion: string; references: string[];
  legacyVersions: string[]; replacementVersions: string[]; retired: Endpoint; replacement: Endpoint;
  studioOSWrapper: string; reviewedAgainst: string; recordedOn: string;
}
const version = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}(\\.[a-z]+)?$(?![\\s\\S])' };
const endpoint = (method: string, path: string) => ({
  type: 'object', additionalProperties: false, required: ['method', 'path'], properties: { method: { const: method }, path: { const: path } },
});
const validateStripe = compileSchema({
  type: 'object', additionalProperties: false,
  required: ['provider', 'operation', 'effectiveVersion', 'references', 'legacyVersions', 'replacementVersions', 'retired', 'replacement', 'studioOSWrapper', 'reviewedAgainst', 'recordedOn'],
  properties: {
    provider: { const: 'stripe' }, operation: { const: 'invoice-preview' }, effectiveVersion: version,
    references: { type: 'array', minItems: 2, maxItems: 8, items: { type: 'string', pattern: '^https://docs\\.stripe\\.com/[a-zA-Z0-9_/-]+$' } },
    legacyVersions: { type: 'array', minItems: 1, maxItems: 20, items: version },
    replacementVersions: { type: 'array', minItems: 1, maxItems: 20, items: version },
    retired: endpoint('GET', '/invoices/upcoming'), replacement: endpoint('POST', '/invoices/create_preview'),
    studioOSWrapper: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$(?![\\s\\S])' },
    reviewedAgainst: { const: 'https://github.com/AxalNetwork/model/issues/279' },
    recordedOn: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$(?![\\s\\S])' },
  },
});

function metadata(input: unknown): StripeMetadata {
  if (validateStripe(input).length) throw new AxalError('EXTERNAL_CONTRACT_METADATA', 'invalid reviewed Stripe metadata');
  const facts = input as StripeMetadata;
  if (facts.legacyVersions.some((one) => facts.replacementVersions.includes(one)) || !facts.replacementVersions.includes(facts.effectiveVersion)) {
    throw new AxalError('EXTERNAL_CONTRACT_METADATA', 'the reviewed version sets overlap or omit the effective version');
  }
  return facts;
}

export type PreviewVerdict = 'incompatible' | 'accepted-contract' | 'unknown' | 'out-of-scope';
/** A dated string outside the reviewed set supplies no compatibility evidence. */
export function previewCompatibility(input: unknown, request: { method: string | null; path: string | null; version: string | null }): PreviewVerdict {
  const fact = metadata(input);
  return classifyPreview(fact, request);
}
function classifyPreview(fact: StripeMetadata, { method, path, version: actual }: { method: string | null; path: string | null; version: string | null }): PreviewVerdict {
  if (path === null) return 'unknown';
  if (path !== fact.retired.path && path !== fact.replacement.path) return 'out-of-scope';
  if (!method || !actual) return 'unknown';
  if (fact.replacementVersions.includes(actual)) return path === fact.replacement.path && method === fact.replacement.method ? 'accepted-contract' : 'incompatible';
  if (fact.legacyVersions.includes(actual) && path === fact.retired.path) return method === fact.retired.method ? 'accepted-contract' : 'incompatible';
  return 'unknown';
}

export type FinancialResult = { state: 'query-error' | 'no-row' | 'malformed-output' | 'missing-field' } | { state: 'computed'; runwayMonths: number };
/** A diagnostic projection of the saved computation. Kept separate from how the product falls back. */
export function financialResult(read: { state: 'query-error' | 'no-row' } | { state: 'row'; computed: unknown }): FinancialResult {
  if (read.state !== 'row') return { state: read.state };
  if (read.computed == null) return { state: 'missing-field' };
  let value: unknown;
  try { value = typeof read.computed === 'string' ? JSON.parse(read.computed) : read.computed; }
  catch { return { state: 'malformed-output' }; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { state: 'malformed-output' };
  const computed = value as Record<string, unknown>;
  const runway = computed['runway_months'] ?? computed['runway'];
  if (runway == null) return { state: 'missing-field' };
  return typeof runway === 'number' && Number.isFinite(runway) && runway >= 0
    ? { state: 'computed', runwayMonths: runway } : { state: 'malformed-output' };
}

export function financialReadContract(ddl: string, query: string) {
  const { schema } = replaySchema(SEED, [{ path: 'fixture/001.sql', text: ddl }]);
  const { state, check } = checkReadResult(query, schema);
  return { state, missingColumns: check.problems.filter((one) => one.kind === 'column-missing' && one.column !== null).map((one) => one.column!),
    wholeRowUnavailable: state === 'query-error', schemaGaps: schema.gaps.map((gap) => gap.code) };
}

interface PinnedFile { path: string; blob: string; text: string }
interface MountedRoute { method: string; path: string; route: string }
interface PreviewCall {
  key: string | null; ref: SourceRef; method: string | null; path: string | null; version: string | null; verdict: PreviewVerdict;
  fields: 'mapped' | 'legacy-fields' | 'unknown' | 'not-reviewed';
  localRoute: Endpoint | null; mounted: MountedRoute[]; failure: 'null-preview' | 'preview-refusal' | 'unknown';
}

function sourceRef(file: PinnedFile, pin: { repository: string; commit: string }, start: number, end: number): SourceRef {
  const preceding = file.text.slice(0, start);
  const clipped = file.text.slice(start, end);
  return { ...pin, schemaVersion: SOURCE_REF_SCHEMA, path: file.path, blob: file.blob, startLine: preceding.split('\n').length,
    endLine: (preceding + clipped).split('\n').length, startByte: Buffer.byteLength(preceding), endByte: Buffer.byteLength(preceding + clipped) };
}
const walk = (node: ts.Node, visit: (node: ts.Node) => void): void => { visit(node); ts.forEachChild(node, (child) => walk(child, visit)); };
const string = (node: ts.Node | undefined): string | null => node && ts.isStringLiteralLike(node) ? node.text : null;
const literalSql = (node: ts.Expression): string | null => {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const lhs = literalSql(node.left), rhs = literalSql(node.right);
    return lhs === null || rhs === null ? null : lhs + rhs;
  }
  return string(node);
};
function ancestor<T extends ts.Node>(node: ts.Node, accept: (node: ts.Node) => node is T): T | null {
  for (let parent = node.parent; parent; parent = parent.parent) if (accept(parent)) return parent;
  return null;
}
function routeOf(call: ts.CallExpression): Endpoint | null {
  for (let node: ts.Node = call; node.parent; node = node.parent) {
    const parent = node.parent;
    if (!ts.isCallExpression(parent) || !ts.isPropertyAccessExpression(parent.expression) || !parent.arguments.some((arg) => arg === node)) continue;
    const method = parent.expression.name.text.toUpperCase();
    const path = string(parent.arguments[0]);
    if (path?.startsWith('/') && ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) return { method, path };
  }
  return null;
}
function methodOf(call: ts.CallExpression): string | null {
  const options = call.arguments[3];
  if (!options) return 'POST';
  if (call.arguments.length !== 4 || !ts.isObjectLiteralExpression(options)) return null;
  let method = 'POST';
  for (const property of options.properties) {
    if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))) return null;
    const key = property.name.text;
    if (!['method', 'moneyKind', 'idempotencyKey'].includes(key)) return null;
    if (key !== 'method') continue;
    const named = string(property.initializer);
    if (!named || !['GET', 'POST', 'DELETE'].includes(named)) return null;
    method = named;
  }
  return method;
}
/** Reviews literal form fields for the supported invoice-preview subset, without evaluating their values. */
function previewFields(body: ts.Expression | undefined): PreviewCall['fields'] {
  if (!body || !ts.isObjectLiteralExpression(body)) return 'unknown';
  const keys = body.properties.map((prop) => prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)) &&
    (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) ? prop.name.text : null);
  if (keys.some((key) => key && /^subscription_(?:items|proration_behavior|proration_date)(?:\[|$)/.test(key))) return 'legacy-fields';
  const covered = /^(?:customer|subscription|automatic_tax\[enabled\]|discounts\[\d+\]\[(?:coupon|promotion_code)\]|subscription_details\[(?:proration_behavior|proration_date)\]|subscription_details\[items\]\[\d+\]\[(?:id|price|quantity)\])$/;
  return keys.some((key) => key === 'customer' || key === 'subscription') && keys.every((key) => key !== null && covered.test(key))
    ? 'mapped' : 'unknown';
}
function failureOf(call: ts.CallExpression): PreviewCall['failure'] {
  const guarded = ancestor(call, ts.isTryStatement);
  const clause = guarded?.catchClause;
  if (!clause || call.getStart() >= guarded.tryBlock.end) return 'unknown';
  for (const statement of clause.block.statements) {
    if (ts.isReturnStatement(statement) && statement.expression && ts.isCallExpression(statement.expression)) {
      const { expression, arguments: args } = statement.expression;
      const details = args[2];
      if (ts.isIdentifier(expression) && expression.text === 'refuse' && args[1]?.getText() === '502' &&
        details && ts.isObjectLiteralExpression(details) && details.properties.some((prop) =>
          ts.isPropertyAssignment(prop) && prop.name.getText() === 'code' && string(prop.initializer) === 'preview_failed')) return 'preview-refusal';
    }
    if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)) {
      const { left, operatorToken, right } = statement.expression;
      if (ts.isIdentifier(left) && ['upcoming', 'dueToday', 'proration', 'total'].includes(left.text) &&
        operatorToken.kind === ts.SyntaxKind.EqualsToken && right.kind === ts.SyntaxKind.NullKeyword) return 'null-preview';
    }
  }
  return 'unknown';
}

function stripeCalls(files: readonly PinnedFile[], pin: { repository: string; commit: string }, meta: StripeMetadata, routes: MountedRoute[]): PreviewCall[] {
  const texts = new Map(files.map((file) => ['/' + file.path, ts.createSourceFile('/' + file.path, file.text, ts.ScriptTarget.Latest, true)]));
  const program = ts.createProgram({
    rootNames: [...texts.keys()], options: { noLib: true, noResolve: true, target: ts.ScriptTarget.Latest },
    host: { getSourceFile: (name) => texts.get(name), fileExists: (name) => texts.has(name), readFile: (name) => texts.get(name)?.text,
      getDefaultLibFileName: () => '/lib.d.ts', getCurrentDirectory: () => '/', getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true, getNewLine: () => '\n', writeFile: () => undefined },
  });
  const checker = program.getTypeChecker();
  const billing = texts.get('/' + BILLING);
  const named = (name: string) => billing?.statements.find((one): one is ts.FunctionDeclaration => ts.isFunctionDeclaration(one) && one.name?.text === name);
  const wrapper = named('stripeCall');
  const header = named('stripeVersionHeaders');
  const version = billing?.statements.filter(ts.isVariableStatement)
    .filter((one) => (one.declarationList.flags & ts.NodeFlags.Const) !== 0)
    .flatMap((one) => [...one.declarationList.declarations]).find((decl) => ts.isIdentifier(decl.name) && decl.name.text === 'STRIPE_API_VERSION');
  const verified = !!wrapper && !!header && digestOf([wrapper.getText(), header.getText()]) === meta.studioOSWrapper;
  const effective = verified ? string(version?.initializer) : null;
  const calls: PreviewCall[] = [];
  for (const file of files) walk(texts.get('/' + file.path)!, (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    const declarations = checker.getSymbolAtLocation(node.expression)?.declarations;
    const declaration = declarations?.length === 1 ? declarations[0] : undefined;
    const local = declaration !== undefined && declaration === wrapper;
    const imported = file.path === CHECKOUT && declaration && ts.isImportSpecifier(declaration) &&
      (declaration.propertyName ?? declaration.name).text === 'stripeCall' &&
      string((declaration.parent.parent.parent as ts.ImportDeclaration).moduleSpecifier)?.replace(/\.ts$/, '') === './billing';
    if (!local && !imported) return;
    const operand = node.arguments[1];
    const path = string(operand);
    if (path === null && operand && ts.isTemplateExpression(operand) && operand.head.text && ![meta.retired.path, meta.replacement.path].some((one) => one.startsWith(operand.head.text))) return;
    const method = verified ? methodOf(node) : null;
    const verdict = classifyPreview(meta, { method, path, version: effective });
    if (verdict === 'out-of-scope') return;
    const localRoute = routeOf(node);
    const mounted = localRoute ? routes.filter((item) => item.route.startsWith(file.path + '#') && item.method === localRoute.method && item.path.endsWith(localRoute.path)) : [];
    const branches: string[] = [];
    for (let at: ts.Node = node; at.parent; at = at.parent) if (ts.isIfStatement(at.parent) && at !== at.parent.expression) {
      branches.push(`${at === at.parent.thenStatement ? 'then' : 'else'}:${at.parent.expression.getText().replace(/\s+/g, ' ')}`);
    }
    const key = localRoute ? digestOf([file.path, localRoute, branches]) : null;
    const fields = path === meta.replacement.path && verdict === 'accepted-contract' ? previewFields(node.arguments[2]) : 'not-reviewed';
    calls.push({ key, ref: sourceRef(file, pin, node.getStart(), node.getEnd()), method, path, version: effective, verdict, fields,
      localRoute, mounted, failure: failureOf(node) });
  });
  return calls;
}

function deckContract(files: PinnedFile[], pin: { repository: string; commit: string }, graph: GraphQueries | undefined, routes: MountedRoute[]) {
  const writer = files.find((one) => one.path === FINANCIALS);
  const deck = files.find((one) => one.path === DECK);
  if (!writer || !deck) return { state: 'unknown' as const };
  const parse = (file: PinnedFile) => ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true);
  function sqlIn(file: PinnedFile, method: string, pattern: RegExp): { text: string; node: ts.CallExpression; ref: SourceRef }[] {
    const hits: { text: string; node: ts.CallExpression; ref: SourceRef }[] = [];
    walk(parse(file), (node) => {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) ||
        node.expression.name.text !== method || !node.arguments[0]) return;
      const text = literalSql(node.arguments[0]);
      if (text && pattern.test(text)) hits.push({ text, node, ref: sourceRef(file, pin, node.getStart(), node.getEnd()) });
    });
    return hits;
  }
  const ddl = sqlIn(writer, 'exec', /^\s*CREATE TABLE IF NOT EXISTS financial_models\s*\(/i);
  const query = sqlIn(deck, 'prepare', /^\s*SELECT\b[\s\S]+\bFROM\s+financial_models\b/i);
  if (ddl.length !== 1 || query.length !== 1) return { state: 'unknown' as const };
  const read = query[0]!;
  const start = ancestor(read.node, ts.isFunctionDeclaration);
  const reached: MountedRoute[] = [];
  let truncated = false;
  if (graph && start?.name) {
    const byId = new Map<string, MountedRoute[]>();
    for (const route of routes) byId.set(route.route, [...(byId.get(route.route) ?? []), route]);
    const queue = [{ id: `${DECK}#${start.name.text}`, depth: 0 }];
    const visited = new Set<string>();
    for (let cursor = 0; cursor < Math.min(queue.length, 100); cursor++) {
      const { id, depth } = queue[cursor]!;
      if (visited.has(id)) continue;
      visited.add(id);
      const end = byId.get(id);
      if (end) { reached.push(...end); continue; }
      if (depth >= 6) { truncated = true; continue; }
      const users = graph.usersOf(id, 40);
      if (users.truncated) truncated = true;
      for (const use of users.results) if (use.kind === 'calls' && !use.test) queue.push({ id: use.from, depth: depth + 1 });
    }
    if (queue.length > 100) truncated = true;
  }
  let end: ts.Node = read.node;
  while (ts.isPropertyAccessExpression(end.parent) && end.parent.expression === end && ts.isCallExpression(end.parent.parent) && end.parent.parent.expression === end.parent) end = end.parent.parent;
  const nullFallback = ts.isCallExpression(end) && ts.isPropertyAccessExpression(end.expression) && end.expression.name.text === 'catch' &&
    end.arguments.length === 1 && ts.isArrowFunction(end.arguments[0]!) && end.arguments[0]!.body.kind === ts.SyntaxKind.NullKeyword;
  return { ...financialReadContract(ddl[0]!.text, read.text), declaration: ddl[0]!.ref, consumer: read.ref, reached, truncated,
    failure: nullFallback ? 'null-row' as const : 'unknown' as const };
}

/** The fixed files are owned product source. A missing file leaves the corresponding diagnosis open. */
export async function auditStudioContracts(options: { git: ReadOnlyGit; commit: string; stripe: unknown; graph?: GraphQueries }) {
  const { git, commit, graph } = options;
  const repository = 'AxalNetwork/StudioOS';
  if (!isFullSha(commit) || git.commit(commit) !== commit ||
    (graph && (graph.info().commit !== commit || graph.info().repository !== repository))) {
    throw new AxalError('PRODUCT_CONTRACT_PIN', 'the contract audit requires an immutable StudioOS source pin');
  }
  const meta = metadata(options.stripe);
  const pin = { repository, commit };
  const selected = git.listTree(commit).filter((entry) => PINNED_PATHS.includes(entry.path) && entry.mode === '100644' && entry.size < 512_000);
  const files: PinnedFile[] = [];
  await git.readBlobs([...new Set(selected.map((one) => one.id))], (id, bytes) => {
    if (gitBlobId(bytes) !== id) throw new AxalError('PRODUCT_CONTRACT_BLOB', 'the product source did not match its pin');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    for (const entry of selected.filter((one) => one.id === id)) files.push({ path: entry.path, blob: id, text });
  });
  const mounted = graph?.endpoints('/', 20_000);
  const calls = stripeCalls(files.filter((file) => file.path === BILLING || file.path === CHECKOUT), pin, meta, mounted?.results ?? []);
  const body = {
    version: 'axal.studioos-contract-audit/1', ...pin, graph: graph?.info().digest ?? null,
    financial: {
      ...deckContract(files, pin, graph, mounted?.results ?? []),
      ownerIssue: 11240,
      review: DECK_CONTRACT_CHECKS,
    },
    previews: {
      operation: meta.operation, effectiveVersion: meta.effectiveVersion, providerDocs: meta.references, metadata: digestOf(meta), ownerIssue: 11194,
      calls, incompatible: calls.filter((one) => one.verdict === 'incompatible' || one.fields === 'legacy-fields').length,
      review: PREVIEW_CONTRACT_CHECKS,
    },
    coverage: { missing: PINNED_PATHS.filter((path) => !files.some((one) => one.path === path)), routeIndex: !graph ? 'unavailable' : mounted?.truncated ? 'truncated' : 'available' },
    evidenceScope: 'declared-source' as const, runtime: 'unverified' as const,
  };
  return { ...body, digest: digestOf(body) };
}

export type StudioContractAudit = Awaited<ReturnType<typeof auditStudioContracts>>;
export function compareStudioContracts(before: StudioContractAudit, after: StudioContractAudit) {
  for (const report of [before, after]) {
    const { digest, ...body } = report;
    if (report.version !== 'axal.studioos-contract-audit/1' || report.repository !== 'AxalNetwork/StudioOS' ||
      !isFullSha(report.commit) || digestOf(body) !== digest) throw new AxalError('PRODUCT_CONTRACT_REPORT', 'invalid pinned contract audit');
  }
  if (before.previews.metadata !== after.previews.metadata) throw new AxalError('PRODUCT_CONTRACT_REPORT', 'compare both source pins with the same provider metadata');
  const calls = before.previews.calls.filter((one) => one.verdict === 'incompatible' || one.fields === 'legacy-fields').map((one) => {
    const old = before.previews.calls.filter((item) => item.key === one.key);
    const matches = one.key && old.length === 1 ? after.previews.calls.filter((item) => item.key === one.key) : [];
    const next = matches.length === 1 ? matches[0]! : null;
    const state = next?.verdict === 'accepted-contract' && next.fields === 'mapped' ? 'replacement-verified' :
      next?.verdict === 'incompatible' || next?.fields === 'legacy-fields' ? 'persists' : 'unresolved';
    return { before: one.ref, after: next?.ref ?? null, state };
  });
  const financial = before.financial.state !== 'query-error' ? 'no-prior-mismatch' : after.financial.state === 'query-error' ? 'persists' :
    after.financial.state === 'row-possible' ? 'declaration-compatible' : 'unresolved';
  const body = { schemaVersion: 'axal.studioos-contract-diff/1', before: before.digest, after: after.digest, financial, calls };
  return { ...body, digest: digestOf(body) };
}
