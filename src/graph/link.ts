/**
 * Turns the facts of one file into edges. Everything it learns about other
 * files comes through `World.ask`, which records the question and the answer.
 * A cached result is reusable exactly when every recorded question still has
 * the same answer, so invalidation follows real dependencies and nothing else.
 */
import { posix } from 'node:path';
import type { EdgeKind, GraphEdge } from './contract.ts';
import type { Conventions } from './conventions.ts';
import type { FactImport, FactTarget, FactUse, FileFacts, Span } from './facts.ts';
import { commandPaths, deployments } from './extract/config.ts';

/** Bump when linking or composing changes what it emits. */
export const LINKER_VERSION = 'link/11';

export interface Edge { kind: EdgeKind; from: string; to: string | null; label: string; resolution: GraphEdge['resolution']; reason: string | null; span: Span }
export type Head = Omit<FileFacts, 'uses'>;
export interface WorldFile { path: string; language: string | null; role: string; provenance: string; indexed: boolean }

/** Answers are strings with a one-letter type, so that they can be stored and compared. */
export type Answer = string;
export const symbolAnswer = (path: string, q: string): Answer => `S${path}#${q}`;
const NO = (reason: string): Answer => `U${reason}`;
const CODE = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.cjs', '.d.ts', '.json'];
const SWAP: [string, string[]][] = [['.js', ['.ts', '.tsx']], ['.jsx', ['.tsx']], ['.mjs', ['.mts']]];
const PYTHON_STDLIB = /^(?:__future__|abc|argparse|ast|asyncio|base64|binascii|bisect|calendar|collections|concurrent|contextlib|copy|csv|ctypes|dataclasses|datetime|decimal|difflib|email|enum|errno|fnmatch|functools|gc|getpass|glob|gzip|hashlib|heapq|hmac|html|http|imaplib|importlib|inspect|io|ipaddress|itertools|json|logging|math|mimetypes|multiprocessing|operator|os|pathlib|pickle|platform|posixpath|pprint|queue|random|re|secrets|select|shlex|shutil|signal|site|smtplib|socket|sqlite3|ssl|stat|statistics|string|struct|subprocess|sys|tarfile|tempfile|textwrap|threading|time|timeit|tokenize|tomllib|traceback|types|typing|unicodedata|unittest|urllib|uuid|venv|warnings|weakref|xml|zipfile|zlib|zoneinfo)(?:\.|$)/;

export class World {
  readonly files: Map<string, WorldFile>;
  readonly conventions: Conventions;
  private readonly generated: ReadonlyMap<string, Conventions['generated'][number]>;
  private readonly heads: (path: string) => Head | null;
  private readonly directories = new Map<string, string[]>();
  private readonly memo = new Map<string, Answer>();
  /** Questions being answered, by depth, and for each depth the outermost open question its answer leaned on. */
  private readonly open = new Map<string, number>();
  private readonly lows: number[] = [];
  /** Answers cut short by a cycle. They hold only until the question that opened the cycle is answered. */
  private readonly provisional = new Map<string, number>();
  private readonly byQ = new Map<string, Map<string, number>>();
  private names: Map<string, string[]> | null = null;
  private readonly decisions = new Map<string, string>();
  private readonly tsconfigs: { directory: string; aliases: Record<string, string> }[] = [];

  constructor(files: WorldFile[], heads: (path: string) => Head | null, conventions: Conventions) {
    this.files = new Map(files.map((file) => [file.path, file]));
    this.heads = heads;
    this.conventions = conventions;
    this.generated = new Map(conventions.generated.map((entry) => [entry.path, entry]));
    for (const { path } of files) {
      const directory = posix.dirname(path);
      const list = this.directories.get(directory);
      if (list) list.push(path); else this.directories.set(directory, [path]);
      for (let up = directory; up !== '.' && !this.directories.has(posix.dirname(up)); up = posix.dirname(up)) this.directories.set(posix.dirname(up), []);
    }
    for (const { path } of files) {
      const head = /tsconfig[^/]*\.json$|\.md$/.test(path) ? heads(path) : null;
      if (head?.aliases) this.tsconfigs.push({ directory: posix.dirname(path) === '.' ? '' : `${posix.dirname(path)}/`, aliases: head.aliases });
      // A decision's own page outranks its entry in the log.
      for (const symbol of head?.symbols ?? []) if (symbol.kind === 'decision' && !symbol.q.includes('~')) {
        const id = `${path}#${symbol.q}`;
        const known = this.decisions.get(symbol.name);
        if (!known || rank(path) < rank(known) || (rank(path) === rank(known) && id < known)) this.decisions.set(symbol.name, id);
      }
    }
    this.tsconfigs.sort((a, b) => b.directory.length - a.directory.length || (a.directory < b.directory ? -1 : 1));
  }

  head(path: string): Head | null {
    return this.generated.has(path) && !this.files.has(path) ? this.virtual(path) : this.heads(path);
  }
  /** The generated modules this commit's build would write, when their generator is present. */
  virtual(path: string): Head | null {
    const entry = this.generated.get(path);
    if (!entry) return null;
    if (this.virtuals.has(path)) return this.virtuals.get(path)!;
    const head = this.write(entry);
    this.virtuals.set(path, head);
    return head;
  }
  private readonly virtuals = new Map<string, Head | null>();
  private write(entry: Conventions['generated'][number]): Head | null {
    const { path } = entry;
    if (this.files.has(path) || !this.files.has(entry.writtenBy)) return null;
    const names = entry.reexports ? this.list(entry.reexports.directory).filter((name) => name.endsWith(entry.reexports!.extension) && !/(?:\.test|\.d)\.[jt]s$/.test(name)) : [];
    const span: Span = [1, 1, 0, 0];
    return {
      symbols: [], routers: [], routes: [], mounts: [], urlCalls: [], wrappers: [], sql: [], env: [], tools: [], lists: [], tables: [], needs: [], bindings: [], pages: [], made: [], paths: [], runs: [], cites: [], supersedes: [], dynamicCalls: 0, problems: [],
      imports: names.map((name) => ({ specifier: posix.relative(posix.dirname(path), name).replace(/^(?!\.)/, './'), how: 'reexport' as const, span })),
      exports: names.map((_, star) => ({ name: '*', star })),
    };
  }
  list(directory: string): string[] { return (this.directories.get(directory) ?? []).slice().sort(); }

  /** Answers a question, once per build. Questions are self-contained strings. */
  ask(question: string): Answer {
    let answer = this.memo.get(question);
    const depth = this.lows.length;
    const lean = (low: number): void => { if (depth) this.lows[depth - 1] = Math.min(this.lows[depth - 1]!, low); };
    if (answer !== undefined) { const low = this.open.get(question) ?? this.provisional.get(question); if (low !== undefined) lean(low); return answer; }
    // Circular re-exports answer "nothing here" for the inner visit.
    this.open.set(question, depth);
    this.lows.push(Infinity);
    this.memo.set(question, NO('circular re-export'));
    const [kind, a = '', b = ''] = question.split('\0');
    answer = kind === 'M' ? this.module(a, b) : kind === 'X' ? this.exported(a, b) : kind === 'N' ? this.member(a, b) : kind === 'T' ? this.functions(a)
      : kind === 'P' ? this.path(a, b) : kind === 'D' ? (this.decisions.has(a) ? `S${this.decisions.get(a)!}` : NO('no such decision')) : kind === 'Q' ? this.suffix(a) : kind === 'G' ? this.glob(a, b)
      : kind === 'K' ? `${this.symbol(a)?.kind ?? ''}` : kind === 'R' ? this.files.get(a)?.role ?? '' : NO('unknown question');
    this.memo.set(question, answer);
    this.open.delete(question);
    const low = this.lows.pop()!;
    if (low < depth) { this.provisional.set(question, low); lean(low); } else if (low === depth) {
      for (const [other, at] of this.provisional) if (at >= depth) { this.provisional.delete(other); this.memo.delete(other); }
    }
    return answer;
  }

  private symbol(id: string): Head['symbols'][number] | undefined {
    const at = id.indexOf('#'); // A private member's name holds a second `#`.
    const path = id.slice(0, at);
    const head = this.head(path);
    if (!head) return undefined;
    let index = this.byQ.get(path);
    if (!index) this.byQ.set(path, index = new Map(head.symbols.map((symbol, i) => [symbol.q, i])));
    return head.symbols[index.get(id.slice(at + 1)) ?? -1];
  }

  private file(candidate: string, python = false): string | null {
    const path = posix.normalize(candidate);
    if (path.startsWith('..')) return null;
    if (this.files.has(path) || this.virtual(path)) return path;
    if (python) return null;
    for (const [from, to] of SWAP) if (path.endsWith(from)) for (const extension of to) { const other = path.slice(0, -from.length) + extension; if (this.files.has(other) || this.virtual(other)) return other; }
    for (const extension of CODE) if (this.files.has(path + extension) || this.virtual(path + extension)) return path + extension;
    for (const extension of CODE) if (this.files.has(`${path}/index${extension}`)) return `${path}/index${extension}`;
    return null;
  }

  private module(from: string, specifier: string): Answer {
    if (this.files.get(from)?.language === 'python') return this.pythonModule(from, specifier);
    const text = specifier.replace(/[?#].*$/, '');
    if (/^(?:https?:|data:)/.test(text)) return `P${text.split('/').slice(0, 3).join('/')}`;
    if (text.startsWith('node:') || text.startsWith('cloudflare:') || text.startsWith('virtual:')) return `P${text}`;
    if (text.startsWith('.') || text.startsWith('/')) {
      const base = text.startsWith('/') ? text.slice(1) : posix.join(posix.dirname(from), text);
      const found = this.file(base);
      return found ? `F${found}` : NO('no such file at this commit');
    }
    for (const { directory, aliases } of this.tsconfigs) {
      if (!from.startsWith(directory)) continue;
      for (const [pattern, target] of Object.entries(aliases)) {
        const star = pattern.endsWith('*');
        if (star ? !text.startsWith(pattern.slice(0, -1)) : text !== pattern) continue;
        const found = this.file(posix.join(directory, star ? target.replace('*', text.slice(pattern.length - 1)) : target));
        return found ? `F${found}` : NO('alias target is not at this commit');
      }
    }
    for (const alias of this.conventions.aliases) {
      if (!text.startsWith(alias.prefix) || !from.startsWith(alias.under) || !this.files.has(alias.statedIn)) continue;
      const found = this.file(alias.target + text.slice(alias.prefix.length));
      return found ? `F${found}` : NO('alias target is not at this commit');
    }
    if (/^(?:@\/|~\/|#)/.test(text)) return NO('alias without a declaration');
    const parts = text.split('/');
    return `P${parts.slice(0, text.startsWith('@') ? 2 : 1).join('/')}`;
  }

  private pythonModule(from: string, specifier: string): Answer {
    const place = (base: string): Answer | null => {
      for (const path of [`${base}.py`, `${base}/__init__.py`]) if (this.files.has(path)) return `F${path}`;
      return this.directories.has(base) && this.list(base).some((name) => name.endsWith('.py')) ? `Y${base}` : null;
    };
    const dots = /^\.*/.exec(specifier)![0].length;
    if (dots) {
      let directory = posix.dirname(from);
      for (let i = 1; i < dots; i += 1) directory = posix.dirname(directory);
      const rest = specifier.slice(dots).replaceAll('.', '/');
      return place(rest ? posix.join(directory, rest) : directory) ?? NO('no such file at this commit');
    }
    if (PYTHON_STDLIB.test(specifier)) return `P${specifier.split('.')[0]}`;
    for (let directory = posix.dirname(from); ; directory = posix.dirname(directory)) {
      const found = place(directory === '.' ? specifier.replaceAll('.', '/') : `${directory}/${specifier.replaceAll('.', '/')}`);
      if (found) return found;
      if (directory === '.') break;
    }
    // A package that starts with a local name but has no file is broken, not external.
    return `P${specifier.split('.')[0]}`;
  }

  /** What `name` means to someone importing it from `path`. */
  private exported(path: string, name: string): Answer {
    if (name === '*') return `F${path}`;
    if (this.files.get(path)?.language === 'python' || this.directories.has(path)) return this.pythonExport(path, name);
    const head = this.head(path);
    if (!head) return this.files.has(path) ? (this.files.get(path)!.indexed ? NO('target file was not parsed') : name === 'default' ? `F${path}` : NO('target file is excluded from the index')) : NO('no such file at this commit');
    if (this.virtual(path) && !head.exports.length) return NO(`exported by a generated module (${this.conventions.generated.find((entry) => entry.path === path)!.writtenBy})`);
    const direct = head.exports.find((entry) => entry.name === name);
    if (direct?.target) return this.target(path, head, direct.target, direct.called);
    if (name !== 'default') {
      let external: Answer | null = null;
      for (const entry of head.exports) {
        if (entry.star === undefined) continue;
        const specifier = head.imports[entry.star]!.specifier;
        const module = specifier === null ? NO('') : this.ask(`M\0${path}\0${specifier}`);
        if (module[0] === 'P') external ??= `P${module.slice(1)}#${name}`;
        if (module[0] !== 'F') continue;
        const found = this.ask(`X\0${module.slice(1)}\0${name}`);
        if (found[0] !== 'U') return found;
      }
      if (external) return external;
    }
    // A JavaScript module can have its types in a file beside it.
    const types = /\.[cm]?js$/.test(path) ? path.replace(/\.([cm]?)js$/, '.d.$1ts') : null;
    const typed = types && this.files.has(types) ? this.head(types)?.exports.find((entry) => entry.name === name) : undefined;
    if (typed?.target) return this.target(types!, this.head(types!)!, typed.target);
    if (/\.(?:json|css|svg|png|jpe?g|webp|md|sql|html|txt|woff2?|wasm)$/.test(path)) return `F${path}`;
    return NO('the module does not export this name');
  }

  private pythonExport(path: string, name: string): Answer {
    const head = this.directories.has(path) ? null : this.head(path);
    const direct = head?.exports.find((entry) => entry.name === name);
    if (direct?.target) return this.target(path, head!, direct.target);
    const directory = head ? (path.endsWith('/__init__.py') ? posix.dirname(path) : null) : path;
    if (directory !== null) for (const candidate of [`${directory}/${name}.py`, `${directory}/${name}/__init__.py`]) if (this.files.has(candidate)) return `F${candidate}`;
    for (const entry of head?.exports ?? []) {
      if (entry.star === undefined) continue;
      const module = this.ask(`M\0${path}\0${head!.imports[entry.star]!.specifier ?? ''}`);
      const found = module[0] === 'F' ? this.ask(`X\0${module.slice(1)}\0${name}`) : NO('');
      if (found[0] !== 'U') return found;
    }
    return NO('the module does not export this name');
  }

  target(path: string, head: Head, target: FactTarget, called = false): Answer { return resolveTarget((question) => this.ask(question), path, head, target, called); }

  /** `S` when the member is a symbol, `V` (with the owner's id) when the owner is an ordinary value. */
  private member(owner: string, name: string): Answer {
    const symbol = this.symbol(owner);
    if (!symbol) return NO('owner is not indexed');
    if (this.symbol(`${owner}.${name}`)) return `S${owner}.${name}`;
    const entry = this.table(owner).find(([known]) => known === name);
    if (entry) { const path = owner.slice(0, owner.indexOf('#')); const found = resolveTarget((question) => this.ask(question), path, this.head(path)!, entry[1]); if (found[0] === 'S' || found[0] === 'P') return found; }
    return `V${owner}`;
  }
  private readonly tables = new Map<string, Map<string, [string, FactTarget][]>>();
  private table(owner: string): [string, FactTarget][] {
    const path = owner.slice(0, owner.indexOf('#'));
    let known = this.tables.get(path);
    if (!known) { const head = this.head(path); this.tables.set(path, known = new Map((head?.tables ?? []).map((table) => [`${path}#${head!.symbols[table.symbol]!.q}`, table.entries]))); }
    return known.get(owner) ?? [];
  }
  /** Names of the functions a constant object holds, for a call that picks one at run time. */
  private functions(owner: string): Answer {
    const symbol = this.symbol(owner);
    if (!symbol) return NO('owner is not indexed');
    const path = owner.slice(0, owner.indexOf('#'));
    const own = this.head(path)!.symbols.filter((item) => item.q.startsWith(`${symbol.q}.`) && !item.q.slice(symbol.q.length + 1).includes('.') && (item.kind === 'function' || item.kind === 'method')).map((item) => item.q.slice(symbol.q.length + 1));
    return `L${[...new Set([...own, ...this.table(owner).map(([name]) => name).filter((name) => !name.includes('.'))])].sort().join('\n')}`;
  }

  /** A repository path as text: relative to the file, else to the nearest ancestor directory that has it. */
  private path(from: string, text: string): Answer {
    const clean = text.replace(/^\.\//, '');
    const found = (candidate: string): string | null => { const path = posix.normalize(candidate); return this.files.has(path) ? path : null; };
    if (/^\.{1,2}\//.test(text)) { const near = found(posix.join(posix.dirname(from), text)); if (near) return `F${near}`; }
    const tail = clean.replace(/^(?:\.\.\/)+/, '').replace(/^\//, '');
    for (let directory = posix.dirname(from); ; directory = posix.dirname(directory)) {
      const hit = found(directory === '.' ? tail : `${directory}/${tail}`);
      if (hit) return `F${hit}`;
      if (directory === '.') return NO('no such file at this commit');
    }
  }

  /** Prose often drops the leading directories. Accepted only when one file at this commit fits. */
  private suffix(text: string): Answer {
    if (this.files.has(text)) return `F${text}`;
    if (!this.names) { this.names = new Map(); for (const path of this.files.keys()) { const name = posix.basename(path); const list = this.names.get(name); if (list) list.push(path); else this.names.set(name, [path]); } }
    const fits = (this.names.get(posix.basename(text)) ?? []).filter((path) => path.endsWith(`/${text}`));
    return fits.length === 1 ? `F${fits[0]!}` : NO(fits.length ? `${fits.length > 9 ? 'many' : fits.length} files end with this path` : 'no such file at this commit');
  }

  private glob(from: string, pattern: string): Answer {
    const absolute = posix.normalize(pattern.startsWith('/') ? pattern.slice(1) : posix.join(posix.dirname(from), pattern));
    const fixed = absolute.slice(0, absolute.search(/[*{?]/)).replace(/[^/]*$/, '');
    const expression = new RegExp(`^${absolute.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\u0002').replace(/\*/g, '[^/]*').replace(/\u0002/g, '(?:.*/)?').replace(/\{([^}]*)\}/g, (_, list: string) => `(?:${list.replaceAll(',', '|')})`)}$`);
    const out: string[] = [];
    for (const path of this.files.keys()) if (path.startsWith(fixed) && expression.test(path)) out.push(path);
    return `L${out.sort().join('\n')}`;
  }
}

const rank = (id: string): number => (/\/decisions\/D\d+/.test(id) ? 0 : /DECISIONS\.md/.test(id) ? 1 : 2);

const moduleQuestion = (path: string, entry: FactImport): string => `${entry.asPath ? 'P' : 'M'}\0${path}\0${entry.specifier}`;

/** What a target written in `path` stands for. `C` marks the result of calling a symbol. */
function resolveTarget(ask: (question: string) => Answer, path: string, head: Head, target: FactTarget, called = false): Answer {
  let answer: Answer;
  if ('local' in target) answer = symbolAnswer(path, head.symbols[target.local]!.q);
  else {
    const specifier = head.imports[target.imp]!.specifier;
    if (specifier === null) return NO('module path is computed');
    const module = ask(moduleQuestion(path, head.imports[target.imp]!));
    if (module[0] === 'F' || module[0] === 'Y') answer = target.name === '*' ? module : ask(`X\0${module.slice(1)}\0${target.name}`);
    else answer = module[0] === 'P' && target.name !== '*' ? `${module}#${target.name}` : module;
  }
  // `api.research.ask`: a group inside an object is not a symbol of its own, but the functions in it are.
  let inside: { owner: string; names: string } | null = null;
  for (const member of target.members ?? []) {
    if (inside) { inside.names += `.${member}`; const found = ask(`N\0${inside.owner}\0${inside.names}`); if (found[0] === 'S') { answer = found; inside = null; } }
    else if (answer[0] === 'S') { const owner = answer.slice(1); answer = ask(`N\0${owner}\0${member}`); if (answer[0] === 'V') inside = { owner, names: member }; }
    else if (answer[0] === 'F' || answer[0] === 'Y') answer = ask(`X\0${answer.slice(1)}\0${member}`);
    else if (answer[0] === 'C') answer = `V${answer.slice(1)}`;
    else break;
  }
  return called && answer[0] === 'S' ? `C${answer.slice(1)}` : answer;
}

export interface Linked { edges: Edge[]; deps: [string, Answer][]; dynamicCalls: number }

export function linkFile(world: World, path: string, head: Head, uses: FactUse[]): Linked {
  const edges: Edge[] = [];
  const deps = new Map<string, Answer>();
  const ask = (question: string): Answer => { const answer = world.ask(question); deps.set(question, answer); return answer; };
  const resolve = (target: FactTarget): Answer => resolveTarget(ask, path, head, target);
  const id = (index: number): string => (index < 0 ? path : `${path}#${head.symbols[index]!.q}`);
  const push = (kind: EdgeKind, from: string, answer: Answer, label: string, span: Span, reason: string | null = null): void => {
    const rest = answer.slice(1);
    edges.push(answer[0] === 'U' ? { kind, from, to: null, label, resolution: 'unresolved', reason: rest, span }
      : answer[0] === 'P' ? { kind, from, to: `pkg:${rest}`, label, resolution: 'external', reason, span }
      : { kind, from, to: answer[0] === 'Y' ? `${rest}/` : rest, label, resolution: 'resolved', reason, span });
  };
  const isTest = ask(`R\0${path}`) === 'test';
  const tested = new Set<string>();
  const tests = (target: string, label: string, span: Span, reason: string | null): void => {
    if (!isTest || tested.has(target) || ask(`R\0${target}`) === 'test') return;
    tested.add(target);
    push('tests', path, `F${target}`, label, span, reason);
  };

  head.imports.forEach((entry, index) => {
    if (entry.how === 'glob') {
      const list = ask(`G\0${path}\0${entry.specifier!}`).slice(1);
      for (const target of list ? list.split('\n') : []) push('imports', path, `F${target}`, entry.specifier!, entry.span, 'import.meta.glob');
      return;
    }
    const answer = entry.specifier === null ? NO('module path is computed') : ask(moduleQuestion(path, entry));
    const generated = answer[0] === 'F' && world.virtual(answer.slice(1)) ? `generated by ${world.conventions.generated.find((item) => item.path === answer.slice(1))!.writtenBy}` : null;
    push('imports', path, answer, entry.specifier ?? entry.text ?? '', entry.span, generated ?? (entry.how === 'static' ? null : entry.how));
    if (answer[0] === 'F') tests(answer.slice(1), entry.specifier!, entry.span, null);
    // `from package import module` depends on the submodule, not only on the package.
    if ((answer[0] === 'F' || answer[0] === 'Y') && path.endsWith('.py')) {
      const names = new Set([...head.exports.flatMap((item) => (item.target && 'imp' in item.target && item.target.imp === index ? [item.target.name] : [])), ...uses.flatMap((use) => ('imp' in use.target && use.target.imp === index ? [use.target.name] : []))]);
      for (const name of [...names].sort()) {
        if (name === '*') continue;
        const found = ask(`X\0${answer.slice(1)}\0${name}`);
        if (found[0] === 'F' && found !== answer) { push('imports', path, found, `${entry.specifier}.${name}`, entry.span, 'submodule'); tests(found.slice(1), entry.specifier!, entry.span, null); }
      }
    }
  });

  if (!path.endsWith('.py')) for (const entry of head.exports) if (entry.target) push('exports', path, resolve(entry.target).replace(/^V/, 'S'), entry.name, 'local' in entry.target ? head.symbols[entry.target.local]!.span : head.imports[entry.target.imp]!.span, entry.called ? 'result of calling the target' : 'imp' in entry.target ? 're-export' : null);

  let dynamicCalls = head.dynamicCalls;
  for (const use of uses) {
    if (use.target.members?.at(-1) === '*') {
      const owner = resolve({ ...use.target, members: use.target.members.slice(0, -1) });
      const names = owner[0] === 'S' ? ask(`T\0${owner.slice(1)}`) : '';
      const list = names[0] === 'L' && names.length > 1 ? names.slice(1).split('\n') : [];
      const found = list.length <= 24 ? list.map((name) => ask(`N\0${owner.slice(1)}\0${name}`)).filter((answer) => answer[0] === 'S' || answer[0] === 'P') : [];
      for (const answer of [...new Set(found)]) push('calls', id(use.by), answer, use.label, use.span, `one of ${list.length} functions of the object; the key is known only at run time`);
      if (!found.length) { dynamicCalls += 1; if (owner[0] === 'S') push('references', id(use.by), owner, use.label, use.span, 'call on a member of a value'); }
      continue;
    }
    const answer = resolve(use.target);
    if (answer[0] === 'V') {
      if (use.via === 'type' ) { dynamicCalls += 1; continue; }
      // `db.select()` on a value: the code depends on `db`, but which function runs is not known.
      push(use.kind === 'extends' ? 'extends' : 'references', id(use.by), `S${answer.slice(1)}`, use.label, use.span, use.kind === 'calls' ? 'call on a member of a value' : 'member of a value');
      if (use.kind === 'calls') dynamicCalls += 1;
    } else push(use.byDefault ? 'references' : use.kind, id(use.by), answer[0] === 'C' ? `S${answer.slice(1)}` : answer, use.label, use.span, use.via === 'type' ? 'receiver class stated in the file' : use.byDefault ? 'the default value of a parameter' : null);
  }

  for (const tool of head.tools) push('registers', id(tool.container), `S${id(tool.symbol)}`, head.symbols[tool.symbol]!.name, head.symbols[tool.symbol]!.span, null);
  for (const tool of head.tools) for (const need of tool.requires ?? []) push('requires', id(tool.symbol), need.endsWith(':?') ? NO('the declared requirement is computed') : `S${need}`, need, head.symbols[tool.symbol]!.span, null);
  for (const entry of head.needs) for (const job of entry.jobs) push('needs', id(entry.by), head.symbols.some((symbol) => symbol.q === `job:${job}`) ? `S${path}#job:${job}` : NO('no such job in this workflow'), job, entry.span, null);

  for (const page of head.pages) {
    for (const { target, label, span } of page.components) push('handles', id(page.symbol), resolve(target).replace(/^[CV]/, 'S'), label, span, null);
    for (const need of page.requires) push('requires', id(page.symbol), need.endsWith(':?') ? NO('the roles are computed') : `S${need}`, need, head.symbols[page.symbol]!.span, 'the browser checks it; the server must check for itself');
  }
  for (const use of head.workflow?.uses ?? []) push('runs', id(use.by), use.path.endsWith('.yml') || use.path.endsWith('.yaml') ? ask(`P\0x\0./${use.path}`) : [`${use.path}/action.yml`, `${use.path}/action.yaml`].map((file) => ask(`P\0x\0./${file}`)).find((answer) => answer[0] === 'F') ?? NO('no such action at this commit'), `./${use.path}`, use.span, 'used by the job');

  const markdown = path.endsWith('.md');
  for (const mention of head.paths) {
    const bare = !mention.text.includes('/');
    if (bare && !markdown) continue;
    let answer = bare ? NO('') : ask(`P\0${path}\0${mention.text}`);
    let short = false;
    if (answer[0] !== 'F' && markdown) { const unique = ask(`Q\0${mention.text}`); if (unique[0] === 'F') { answer = unique; short = true; } else if (bare) continue; else answer = unique; }
    const decision = mention.by >= 0 && head.symbols[mention.by]!.kind === 'decision';
    // In code a string that names no file is usually a fixture or a key. In a decision it is a stale pointer.
    if (answer[0] !== 'F' && !decision) continue;
    if (answer === `F${path}`) continue;
    push(decision ? 'decides' : 'references', id(mention.by), answer, mention.text, mention.span, answer[0] !== 'F' ? null : short ? 'short path that only one file ends with' : markdown ? 'path in prose' : 'path literal');
    if (answer[0] === 'F') tests(answer.slice(1), mention.text, mention.span, 'names the file as text');
  }
  const own = new Set(head.symbols.filter((symbol) => symbol.kind === 'decision').map((symbol) => symbol.name));
  for (const cite of head.cites) if (!own.has(cite.id)) push('cites', path, ask(`D\0${cite.id}`), cite.id, cite.span);
  for (const relation of head.supersedes) {
    const from = ask(`D\0${relation.from}`);
    push('supersedes', from[0] === 'S' ? from.slice(1) : path, ask(`D\0${relation.to}`), `${relation.from} -> ${relation.to}`, relation.span);
  }

  for (const run of head.runs) {
    const base = run.cwd || (path.startsWith('.github/') ? '' : posix.dirname(path));
    const inside = (text: string): string => posix.normalize(posix.join(base || '.', text));
    for (const text of commandPaths(run.command)) {
      const answer = ask(`P\0${inside('x')}\0./${text.replace(/^\.\//, '')}`);
      push('runs', id(run.by), answer, text, run.span);
      if (isTest && answer[0] === 'F') tests(answer.slice(1), text, run.span, null);
    }
    for (const { config, dry, env, cwd } of deployments(run.command)) {
      if (dry) continue;
      const files = config === null ? ['wrangler.toml', 'wrangler.jsonc', 'wrangler.json'] : [config];
      const computed = config !== null && /[$`*]/.test(config);
      const found = computed ? undefined : files.map((file) => inside(posix.join(cwd, file))).filter((file) => !file.startsWith('..')).map((file) => ask(`P\0x\0./${file}`)).find((answer) => answer[0] === 'F');
      push('deploys', id(run.by), found ?? NO(computed ? 'the configuration is computed' : 'no such file at this commit'), config ?? 'wrangler deploy', run.span, env === null ? null : `env ${env || '(top level)'}`);
    }
    for (const match of run.command.matchAll(/\bnpm(?:\s+--prefix[= ](\S+))?\s+(?:run\s+|(?=test\b))(?:--prefix[= ](\S+)\s+)?([\w:.-]+)/g)) {
      const manifest = inside(posix.join(match[1] ?? match[2] ?? '.', 'package.json'));
      const script = `${manifest}#script:${match[3]}`;
      push('runs', id(run.by), ask(`K\0${script}`) ? `S${script}` : NO('no such npm script'), `npm run ${match[3]}`, run.span);
    }
  }
  return { edges, deps: [...deps], dynamicCalls };
}
