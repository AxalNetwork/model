/**
 * Facts of configuration: wrangler (TOML, JSONC), GitHub workflow jobs, npm
 * scripts and tsconfig aliases. These are positional line readers for the
 * shapes such files use, not general TOML or YAML parsers: a line they do not
 * recognise yields no fact, and a wrong value is never guessed.
 */
import ts from 'typescript';
import { emptyFacts, Positions, SymbolTable, type FileFacts, type Span } from '../facts.ts';

/** Wrangler table -> the binding kind it declares and the key that names the binding. */
const BINDINGS: Record<string, { kind: string; key: string }> = {
  'd1_databases': { kind: 'd1', key: 'binding' }, 'kv_namespaces': { kind: 'kv', key: 'binding' }, 'r2_buckets': { kind: 'r2', key: 'binding' },
  'queues.producers': { kind: 'queue', key: 'binding' }, 'queues.consumers': { kind: 'queue-consumer', key: 'queue' }, 'durable_objects.bindings': { kind: 'durable-object', key: 'name' },
  'workflows': { kind: 'workflow', key: 'binding' }, 'services': { kind: 'service', key: 'binding' }, 'ai': { kind: 'ai', key: 'binding' },
  'assets': { kind: 'assets', key: 'binding' }, 'browser': { kind: 'browser', key: 'binding' }, 'vectorize': { kind: 'vectorize', key: 'binding' },
  'hyperdrive': { kind: 'hyperdrive', key: 'binding' }, 'analytics_engine_datasets': { kind: 'analytics', key: 'binding' }, 'send_email': { kind: 'email', key: 'name' },
  'version_metadata': { kind: 'version-metadata', key: 'binding' }, 'unsafe.bindings': { kind: 'unsafe', key: 'name' }, 'dispatch_namespaces': { kind: 'dispatch', key: 'binding' },
  'mtls_certificates': { kind: 'mtls', key: 'binding' }, 'images': { kind: 'images', key: 'binding' }, 'containers': { kind: 'container', key: 'class_name' },
  'ratelimits': { kind: 'ratelimit', key: 'name' }, 'secrets_store_secrets': { kind: 'secret-store', key: 'binding' }, 'pipelines': { kind: 'pipeline', key: 'binding' },
};
interface Table { path: string; values: Map<string, { value: string; span: Span }>; span: Span }

function emit(facts: FileFacts, tables: Table[]): void {
  const symbols = new SymbolTable();
  for (const table of tables) {
    const env = /^env\.([^.]+)\.?(.*)$/.exec(table.path);
    const [scope, path] = env ? [env[1]!, env[2]!] : ['', table.path];
    if (path === '' && !scope) {
      const main = table.values.get('main');
      if (main) facts.worker = { name: table.values.get('name')?.value ?? '', main: main.value, span: main.span };
      continue;
    }
    const add = (name: string, kind: string, span: Span, extra: { className?: string; script?: string; queue?: string; deadLetter?: string } = {}): void => {
      const symbol = symbols.add({ name, q: `${scope ? `env.${scope}.` : ''}${name}`, kind: kind === 'workflow' ? 'workflow' : 'binding', exported: true, span });
      facts.bindings.push({ name, kind, env: scope, span, symbol, ...extra });
    };
    if (path === 'vars') { for (const [name, { span }] of table.values) add(name, 'var', span); continue; }
    const spec = BINDINGS[path];
    const named = spec && table.values.get(spec.key);
    if (!spec || !named || !named.value) continue;
    const className = table.values.get('class_name')?.value;
    const script = table.values.get('script_name')?.value;
    const queue = spec.kind === 'queue' ? table.values.get('queue')?.value : undefined;
    const deadLetter = spec.kind === 'queue-consumer' ? table.values.get('dead_letter_queue')?.value : undefined;
    add(named.value, spec.kind, table.span, { ...(className ? { className } : {}), ...(script ? { script } : {}), ...(queue ? { queue } : {}), ...(deadLetter ? { deadLetter } : {}) });
  }
  facts.symbols = symbols.list;
}

export function extractWranglerToml(text: string): FileFacts {
  const facts = emptyFacts();
  const positions = new Positions(text);
  const tables: Table[] = [{ path: '', values: new Map(), span: positions.span(0, 0) }];
  let offset = 0;
  for (const line of text.split('\n')) {
    const at = offset;
    offset += line.length + 1;
    const span = positions.span(at, at + line.trimEnd().length);
    const header = /^\s*\[\[?\s*([A-Za-z0-9_.-]+)\s*\]\]?\s*(?:#.*)?$/.exec(line);
    if (header) { tables.push({ path: header[1]!, values: new Map(), span }); continue; }
    const table = tables[tables.length - 1]!;
    const pair = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (pair) {
      const value = /^"((?:[^"\\]|\\.)*)"|^'([^']*)'/.exec(pair[2]!);
      table.values.set(pair[1]!, { value: value ? value[1] ?? value[2] ?? '' : '', span });
      table.span = [table.span[0], span[1], table.span[2], span[3]];
    }
    // `bindings = [ { name = "X", class_name = "Y" } ]`, one inline table per binding.
    for (const inline of line.matchAll(/\{([^{}]*)\}/g)) {
      if (/^\s*#/.test(line)) break;
      const key = pair?.[1] ?? 'bindings';
      const values = new Map([...inline[1]!.matchAll(/([\w-]+)\s*=\s*"([^"]*)"/g)].map((match) => [match[1]!, { value: match[2]!, span }]));
      if (key === 'bindings' || BINDINGS[key]) tables.splice(tables.length - 1, 0, { path: BINDINGS[key] ? key : `${table.path}.bindings`, values, span });
    }
  }
  emit(facts, tables);
  return facts;
}

function json(text: string): ts.JsonSourceFile { return ts.parseJsonText('/file.json', text); }
const literal = (node: ts.Expression | undefined): string => (node && ts.isStringLiteralLike(node) ? node.text : '');
const properties = (node: ts.Expression | undefined): [string, ts.Expression, ts.PropertyAssignment][] =>
  node && ts.isObjectLiteralExpression(node) ? node.properties.flatMap((property) => (ts.isPropertyAssignment(property) && ts.isStringLiteralLike(property.name) ? [[property.name.text, property.initializer, property] as [string, ts.Expression, ts.PropertyAssignment]] : [])) : [];

export function extractWranglerJson(text: string): FileFacts {
  const facts = emptyFacts();
  const positions = new Positions(text);
  const source = json(text);
  const span = (node: ts.Node): Span => positions.span(node.getStart(source), node.getEnd());
  const tables: Table[] = [];
  const walk = (node: ts.Expression, path: string): void => {
    if (ts.isArrayLiteralExpression(node)) { node.elements.forEach((element) => walk(element, path)); return; }
    if (!ts.isObjectLiteralExpression(node)) return;
    const values = new Map<string, { value: string; span: Span }>();
    for (const [name, value, property] of properties(node)) {
      if (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value)) walk(value, path ? `${path}.${name}` : name);
      else values.set(name, { value: literal(value), span: span(property) });
    }
    tables.push({ path, values, span: span(node) });
  };
  const root = source.statements[0]?.expression;
  if (root) walk(root, '');
  emit(facts, tables);
  return facts;
}

const SCRIPT_PATH = /(?:^|[\s"'=(])((?:\.{0,2}\/)?(?:[\w@.-]+\/)*[\w@.-]+\.(?:ts|mts|js|mjs|cjs|py|sh|sql))(?=$|[\s"');&|])/g;
export const commandPaths = (command: string): string[] => [...new Set([...command.matchAll(SCRIPT_PATH)].map((match) => match[1]!))];

export function extractPackageJson(text: string): FileFacts {
  const facts = emptyFacts();
  const positions = new Positions(text);
  const source = json(text);
  const symbols = new SymbolTable();
  for (const [key, value] of properties(source.statements[0]?.expression)) {
    if (key !== 'scripts') continue;
    for (const [name, command, property] of properties(value)) {
      const span = positions.span(property.getStart(source), property.getEnd());
      const by = symbols.add({ name, q: `script:${name}`, kind: 'job', exported: true, span });
      facts.runs.push({ by, command: literal(command), cwd: '', span });
    }
  }
  facts.symbols = symbols.list;
  return facts;
}

export function extractTsconfig(text: string): FileFacts {
  const facts = emptyFacts();
  const root = json(text).statements[0]?.expression;
  const compiler = properties(root).find(([key]) => key === 'compilerOptions')?.[1];
  const paths = properties(compiler).find(([key]) => key === 'paths')?.[1];
  const base = literal(properties(compiler).find(([key]) => key === 'baseUrl')?.[1]) || '.';
  const aliases: Record<string, string> = {};
  for (const [from, to] of properties(paths)) if (ts.isArrayLiteralExpression(to)) { const first = literal(to.elements[0]); if (first) aliases[from] = `${base}/${first}`; }
  if (Object.keys(aliases).length) facts.aliases = aliases;
  return facts;
}

/** `wrangler deploy` in a command, however wrangler is started. `config` is null when none is named. */
export function deployments(command: string): { config: string | null; dry: boolean; env: string | null; cwd: string }[] {
  let cwd = '.';
  return command.replace(/\\\n/g, ' ').split(/\n|;|&&|\|\|/).flatMap((line) => {
    const moved = /^\s*cd\s+([\w./-]+)\s*$/.exec(line);
    if (moved) cwd = moved[1]!;
    const found = /(?:^|[\s/'"(])wrangler(?:@[\w.-]+|\.js)?["']?\s+(?:versions\s+)?deploy(?=\s|$|["')])(.*)$/.exec(line);
    // `echo "wrangler deploy failed"` runs nothing.
    if (!found || /^\s*(?:#|(?:echo|printf)\b)/.test(line.replace(/^\s*(?:if|then|else)\s+/, ''))) return [];
    const option = (names: string): string | null => { const value = new RegExp(`\\s(?:${names})(?:=|\\s+)("[^"]*"|'[^']*'|[^\\s|]+)`).exec(found[1]!); return value ? value[1]!.replace(/^["']|["')]+$/g, '') : null; };
    return [{ config: option('--config|-c'), dry: /\s--dry-run\b/.test(found[1]!), env: option('--env|-e'), cwd }];
  });
}

/** Jobs of a workflow and the commands their steps run. */
export function extractWorkflow(text: string): FileFacts {
  const facts = emptyFacts();
  const positions = new Positions(text);
  const symbols = new SymbolTable();
  const lines = text.split('\n');
  const offsets: number[] = [];
  lines.reduce((at, line) => { offsets.push(at); return at + line.length + 1; }, 0);
  const indent = (line: string): number => line.length - line.trimStart().length;
  const blank = (line: string): boolean => /^\s*(?:#|$)/.test(line);
  const workflow = { name: '', after: [] as { name: string; span: Span }[], uses: [] as { by: number; path: string; span: Span }[], sets: [] as { by: number; name: string; span: Span }[] };
  facts.workflow = workflow;
  const plain = (value: string): string => value.replace(/\s+#.*$/, '').trim().replace(/^(["'])(.*)\1$/, '$2');
  const spanOf = (i: number, j = i): Span => positions.span(offsets[i]!, offsets[j]! + lines[j]!.length);
  /** The names of an `env:` mapping that starts at line `i`. */
  const sets = (i: number, by: number): void => {
    const head = /^(\s*(?:-\s+)?)env:\s*(?:#.*)?$/.exec(lines[i]!);
    if (!head) return;
    let inner = -1;
    for (let j = i + 1; j < lines.length && (blank(lines[j]!) || indent(lines[j]!) > head[1]!.length); j += 1) {
      if (blank(lines[j]!)) continue;
      if (inner < 0) inner = indent(lines[j]!);
      const name = indent(lines[j]!) === inner ? /^\s*([A-Za-z_]\w*):/.exec(lines[j]!)?.[1] : undefined;
      if (name) workflow.sets.push({ by, name, span: spanOf(j) });
    }
  };
  lines.forEach((line, i) => { if (/^env:/.test(line)) sets(i, -1); });
  for (let i = 0; i < lines.length && !/^jobs:/.test(lines[i]!); i += 1) {
    const title = /^name:\s*(.+)$/.exec(lines[i]!);
    if (title) workflow.name = plain(title[1]!);
    if (!/^\s+workflow_run:\s*$/.test(lines[i]!)) continue;
    const depth = indent(lines[i]!);
    for (let j = i + 1; j < lines.length && (blank(lines[j]!) || indent(lines[j]!) > depth); j += 1) {
      const list = /^\s*workflows:\s*(.*)$/.exec(lines[j]!);
      if (!list) continue;
      const value = plain(list[1]!);
      if (value) workflow.after.push(...value.replace(/^\[|\]$/g, '').split(',').map((name) => ({ name: plain(name), span: spanOf(j) })).filter(({ name }) => name));
      else for (let k = j + 1; k < lines.length && (blank(lines[k]!) || /^\s*-\s/.test(lines[k]!)); k += 1) { const item = /^\s*-\s+(.+)$/.exec(lines[k]!); if (item) workflow.after.push({ name: plain(item[1]!), span: spanOf(k) }); }
    }
  }
  const jobsAt = lines.findIndex((line) => /^jobs:\s*(?:#.*)?$/.test(line));
  if (jobsAt < 0) return facts;
  let level = -1;
  for (let i = jobsAt + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (blank(line)) continue;
    const depth = indent(line);
    if (depth === 0) break;
    if (level < 0) level = depth;
    if (depth === level) {
      const name = /^\s*["']?([\w-]+)["']?:/.exec(line)?.[1];
      if (!name) continue;
      let end = i;
      for (let j = i + 1; j < lines.length && (blank(lines[j]!) || indent(lines[j]!) > level); j += 1) if (!blank(lines[j]!)) end = j;
      let title = name;
      for (let j = i + 1; j <= end; j += 1) { const found = /^\s*name:\s*(.+?)\s*$/.exec(lines[j]!); if (found && indent(lines[j]!) === indent(lines[i + 1]!) ) { title = found[1]!.replace(/^(["'])(.*)\1$/, '$2').replace(/\s+#.*$/, ''); break; } }
      const by = symbols.add({ name: title, q: `job:${name}`, kind: 'job', exported: true, span: positions.span(offsets[i]!, offsets[end]! + lines[end]!.length) });
      for (let j = i + 1; j <= end; j += 1) {
        const found = indent(lines[j]!) === indent(lines[i + 1]!) ? /^\s*needs:\s*(.*)$/.exec(lines[j]!) : null;
        if (!found) continue;
        let last = j;
        let value = found[1]!.replace(/\s+#.*$/, '');
        if (value.trim() === '') for (let k = j + 1; k <= end && (blank(lines[k]!) || /^\s*-\s/.test(lines[k]!)); k += 1) { value += ` ${lines[k]!.replace(/#.*$/, '').replace(/^\s*-/, '')}`; last = k; }
        else if (value.includes('[')) for (let k = j; !value.includes(']') && k < end; k += 1) { value += ` ${lines[k + 1]!}`; last = k + 1; }
        const jobs = [...value.matchAll(/[\w-]+/g)].map((match) => match[0]);
        if (jobs.length) facts.needs.push({ by, jobs, span: positions.span(offsets[j]!, offsets[last]! + lines[last]!.length) });
      }
      for (let j = i + 1; j <= end; j += 1) {
        sets(j, by);
        const used = /^\s*(?:-\s+)?uses:\s*["']?\.\/([^"'\s#]+)/.exec(lines[j]!);
        if (used) workflow.uses.push({ by, path: used[1]!.replace(/\/$/, ''), span: spanOf(j) });
      }
      let cwd = '';
      for (let j = i + 1; j <= end; j += 1) {
        const text = lines[j]!;
        const directory = /^\s*-?\s*working-directory:\s*(\S+)/.exec(text);
        if (directory && !/^\s*steps:/.test(text) && lines.slice(i, j).some((before) => /^\s*defaults:/.test(before)) && !lines.slice(i, j).some((before) => /^\s*steps:/.test(before))) cwd = directory[1]!;
        const run = /^(\s*(?:-\s*)?)run:\s*(.*)$/.exec(text);
        if (!run || run[2]!.trim() === '') continue; // An empty one is `defaults.run`, a mapping.
        const column = run[1]!.length;
        let command = run[2]!;
        let k = j;
        if (/^[|>][+-]?\s*(?:#.*)?$/.test(command)) {
          const body: string[] = [];
          for (k = j + 1; k < lines.length && (lines[k]!.trim() === '' || indent(lines[k]!) > column); k += 1) if (!/^\s*#/.test(lines[k]!)) body.push(lines[k]!.trim());
          command = body.join('\n');
          k -= 1;
        }
        // The step's own directory, written before or after its `run`.
        let from = j;
        while (from > i && !/^\s*-\s/.test(lines[from]!)) from -= 1;
        let to = k + 1;
        while (to <= end && !/^\s*-\s/.test(lines[to]!)) to += 1;
        const own = [...lines.slice(from, j), ...lines.slice(k + 1, to)].flatMap((other) => /^\s*(?:-\s*)?working-directory:\s*(\S+)/.exec(other)?.[1] ?? [])[0];
        const where = (own ?? cwd).replace(/\$\{\{\s*github\.workspace\s*\}\}\/?/, '');
        facts.runs.push({ by, command, cwd: where, span: positions.span(offsets[j]! + column, offsets[k]! + lines[k]!.length) });
      }
    }
  }
  facts.symbols = symbols.list;
  return facts;
}
