/**
 * Whole-repository relations that no single file states: which URL a route
 * answers after every mount, which route a frontend request reaches, which
 * tables exist, and which binding an `env.NAME` means. Recomputed on every
 * build from per-file facts, so it needs no invalidation rule of its own.
 */
import { posix } from 'node:path';
import type { FactArgument, FactMount, FactTarget, RouterRef, Span, WrapperMethod } from './facts.ts';
import { commandPaths } from './extract/config.ts';
import type { Answer, Edge, Head, World } from './link.ts';

export interface Endpoint { app: string; method: string; path: string; route: string; seq: number; mounts: string[]; middleware: Applied[] }
/** The place of the `use` as `path:line,line,byte,byte`, its full pattern, the function, the call as written, and whether it surely covers the route. */
export type Applied = [at: string, pattern: string | null, target: string | null, text: string, always: 0 | 1]
export interface Located extends Edge { path: string }
export interface Composed { edges: Located[]; endpoints: Endpoint[]; tables: string[] }

const HOLE = '\u0001';
const joinPath = (a: string, b: string): string => {
  const left = a.replace(/\/+$/, '');
  const right = b === '' || b === '/' ? '' : b.startsWith('/') ? b : `/${b}`;
  return `${left}${right}` || '/';
};

/** 2: the request surely has this shape. 1: it could, if an interpolation takes one value. 0: no. */
export function matchPath(pattern: string, request: string): 0 | 1 | 2 {
  const want = pattern.split('/').filter(Boolean);
  const have = request.split('/').filter(Boolean);
  let sure: 1 | 2 = 2;
  for (let i = 0; i < want.length; i += 1) {
    const segment = want[i]!;
    if (segment === '*') return sure;
    const value = have[i];
    const parameter = segment.startsWith(':') ? /^:([\w-]+)(\{.*\})?(\?)?$/.exec(segment) : null;
    if (value === undefined) return parameter?.[3] && i === want.length - 1 ? sure : 0;
    if (parameter) {
      if (parameter[2] && !value.includes(HOLE)) { try { if (!new RegExp(`^${parameter[2].slice(1, -1)}$`).test(value)) return 0; } catch { sure = 1; } }
    } else if (value.includes(HOLE)) {
      const pieces = value.split(HOLE).map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      if (!new RegExp(`^${pieces.join('.*')}$`).test(segment)) return 0;
      sure = 1;
    } else if (segment !== value) return 0;
  }
  return have.length === want.length ? sure : 0;
}

/** The middleware whose pattern covers a route's path. A parameter of the route can take any value, so it may only `maybe` match. */
function covering(active: Applied[], path: string): Applied[] {
  const shape = path.split('/').map((segment) => (/^:/.test(segment) || segment === '*' ? HOLE : segment)).join('/');
  return active.flatMap(([at, pattern, target, text]): Applied[] => {
    if (pattern === null) return [[at, pattern, target, text, 0]];
    const level = matchPath(pattern, shape);
    return level ? [[at, pattern, target, text, level === 2 ? 1 : 0]] : [];
  });
}

interface Node { id: string; path: string; prefix: string }
interface Entry { seq: number; kind: 'route' | 'mount' | 'middleware'; target?: string | null; text?: string; path: string | null; method?: string; route?: string; child?: string; edge: string }

export function compose(world: World, heads: Map<string, Head>): Composed {
  const edges: Located[] = [];
  const push = (path: string, kind: Edge['kind'], from: string, answer: Answer, label: string, span: Span, reason: string | null = null): void => {
    const rest = answer.slice(1);
    edges.push(answer[0] === 'U' ? { path, kind, from, to: null, label, resolution: 'unresolved', reason: rest, span }
      : { path, kind, from, to: answer[0] === 'P' ? `pkg:${rest}` : rest, label, resolution: answer[0] === 'P' ? 'external' : 'resolved', reason, span });
  };
  const id = (path: string, head: Head, index: number): string => (index < 0 ? path : `${path}#${head.symbols[index]!.q}`);

  // --- Routers and mounts ------------------------------------------------

  const routers = new Map<string, Node>();
  const factories = new Map<string, string>();
  for (const [path, head] of heads) for (const router of head.routers) {
    const key = `${path}#${router.key}`;
    routers.set(key, { id: key, path, prefix: router.prefix });
    if (router.factory !== undefined) factories.set(id(path, head, router.factory), key);
  }
  const made = new Map<string, { path: string; head: Head; target: FactTarget }>();
  for (const [path, head] of heads) for (const value of head.made) made.set(id(path, head, value.symbol), { path, head, target: value.target });
  const routerOf = (path: string, head: Head, ref: RouterRef): Answer => {
    if ('key' in ref) return routers.has(`${path}#${ref.key}`) ? `S${path}#${ref.key}` : `Urouter expression is not followed`;
    if ('param' in ref) return 'Urouter is a parameter';
    const answer = world.target(path, head, ref.target, ref.called ?? false);
    const target = answer.slice(1);
    if (answer[0] === 'S' && routers.has(target)) return answer;
    if ((answer[0] === 'C' || answer[0] === 'S') && factories.has(target)) return `S${factories.get(target)!}`;
    const built = made.get(target);
    if (answer[0] === 'S' && built) { const factory = factories.get(world.target(built.path, built.head, built.target).slice(1)); if (factory) return `S${factory}`; }
    return answer[0] === 'U' ? answer : answer[0] === 'P' ? `Uhandler comes from ${target}` : 'Utarget is not a router';
  };

  const lists = new Map<string, string[]>();
  for (const [path, head] of heads) for (const list of head.lists) lists.set(id(path, head, list.symbol), list.values);
  /** The patterns of one `use`; null for one that is only known at run time. */
  const patterns = (path: string, head: Head, mount: FactMount): (string | null)[] => {
    if (mount.path !== null || !mount.over) return [mount.path];
    const { list, prefix, suffix } = mount.over;
    const values = lists.get(world.target(path, head, list).slice(1));
    return values ? values.map((value) => `${prefix}${value}${suffix}`) : [null];
  };
  const routePaths = (path: string, head: Head, route: Head['routes'][number]): (string | null)[] => {
    if (route.path !== null || !route.over) return [route.path];
    const { list, prefix, suffix } = route.over;
    return lists.get(world.target(path, head, list).slice(1))?.map((value) => `${prefix}${value}${suffix}`) ?? [null];
  };
  const entries = new Map<string, Entry[]>();
  const mounted = new Set<string>();
  const add = (router: string, entry: Entry): void => { const list = entries.get(router); if (list) list.push(entry); else entries.set(router, [entry]); };
  const handled = (path: string, head: Head, from: string, handlers: FactTarget[], span: Span): void => {
    for (const handler of handlers) {
      const answer = world.target(path, head, handler);
      const label = 'local' in handler ? head.symbols[handler.local]!.name : handler.name;
      push(path, 'handles', from, answer.replace(/^[CV]/, 'S'), [label, ...(handler.members ?? [])].join('.'), span);
    }
  };
  for (const [path, head] of heads) {
    for (const route of head.routes) {
      const from = id(path, head, route.symbol);
      const owner = routerOf(path, head, route.router);
      if (owner[0] === 'S') for (const each of routePaths(path, head, route)) add(owner.slice(1), { seq: route.at ?? route.span[2], kind: 'route', method: route.method, path: each, route: from, edge: from });
      handled(path, head, from, route.handlers, route.span);
    }
    for (const mount of head.mounts) {
      if (mount.parent === null) continue;
      const parent = routerOf(path, head, mount.parent);
      const from = parent[0] === 'S' ? parent.slice(1) : path;
      if (mount.middleware) {
        handled(path, head, from, mount.before ?? [], mount.span);
        if (parent[0] !== 'S') continue;
        const targets = (mount.before ?? []).map((target) => world.target(path, head, target)).map((answer) => (answer[0] === 'U' ? null : answer[0] === 'P' ? `pkg:${answer.slice(1)}` : answer.slice(1)));
        for (const pattern of patterns(path, head, mount)) for (const target of targets.length ? targets : [null]) add(from, { seq: mount.at ?? mount.span[2], kind: 'middleware', path: pattern, target, text: mount.text ?? '', edge: `${path}:${mount.span.join(',')}` });
        continue;
      }
      const child = routerOf(path, head, mount.child);
      push(path, 'mounts', from, child, mount.path ?? '?', mount.span);
      if (parent[0] === 'S' && child[0] === 'S') {
        add(from, { seq: mount.at ?? mount.span[2], kind: 'mount', path: mount.path, child: child.slice(1), edge: `${path}:${mount.span[0]}` });
        mounted.add(child.slice(1));
      }
    }
  }

  // Route modules that a generated registry mounts: after every written mount, or just before a named router.
  for (const registry of world.conventions.registries) {
    if (!routers.has(registry.app) || !world.files.has(registry.statedIn)) continue;
    let after = Number.MAX_SAFE_INTEGER / 2;
    for (const path of world.list(registry.directory)) {
      const head = heads.get(path);
      if (!head || posix.basename(path).startsWith('_') || path.endsWith('.d.ts')) continue;
      head.mounts.forEach((mount, index) => {
        if (mount.parent !== null) return;
        const child = routerOf(path, head, mount.child);
        push(path, 'mounts', registry.app, child, mount.path ?? '?', mount.span, `mounted through ${registry.statedIn}`);
        if (child[0] !== 'S') return;
        const before = (mount.before ?? []).map((target) => routerOf(path, head, { target })).filter((answer) => answer[0] === 'S').map((answer) => answer.slice(1));
        const first = (entries.get(registry.app) ?? []).filter((entry) => entry.child !== undefined && before.includes(entry.child)).map((entry) => entry.seq);
        const seq = first.length ? Math.min(...first) - 0.5 + index / 1000 : (after += 1);
        add(registry.app, { seq, kind: 'mount', path: mount.path, child: child.slice(1), edge: `${path}:${mount.span[0]}` });
        mounted.add(child.slice(1));
      });
    }
  }

  const endpoints: Endpoint[] = [];
  /** Per app: prefixes under which a route or mount has a path only known at run time. */
  const computed = new Map<string, string[]>();
  for (const app of [...routers.keys()].sort()) {
    if (mounted.has(app)) continue;
    let seq = 0;
    /** Middleware registered so far. Hono runs it for every later route of the app that its pattern covers. */
    const active: Applied[] = [];
    const walk = (router: string, prefix: string, chain: string[], seen: string[]): void => {
      if (seen.includes(router)) return;
      const base = joinPath(prefix, routers.get(router)!.prefix);
      for (const entry of (entries.get(router) ?? []).slice().sort((a, b) => a.seq - b.seq || (a.edge < b.edge ? -1 : 1))) {
        if (entry.kind === 'middleware') { active.push([entry.edge, entry.path === null ? null : joinPath(base, entry.path), entry.target ?? null, entry.text ?? '', 0]); continue; }
        if (entry.path === null) { const list = computed.get(app); if (list) list.push(base); else computed.set(app, [base]); continue; }
        if (entry.kind === 'route') endpoints.push({ app, method: entry.method!, path: joinPath(base, entry.path), route: entry.route!, seq: (seq += 1), mounts: chain, middleware: covering(active, joinPath(base, entry.path)) });
        else walk(entry.child!, joinPath(base, entry.path), [...chain, entry.edge], [...seen, router]);
      }
    };
    walk(app, '', [], []);
  }

  // --- Requests ----------------------------------------------------------

  interface Wrapper { prefix: string; param: number; method: WrapperMethod }
  /** The method a call has once its helper is known. */
  const methodFor = (method: WrapperMethod, rest: FactArgument[] | undefined): string | null => {
    if (method === null || typeof method === 'string') return method;
    if ('options' in method) return rest?.[method.options - 1] ? rest[method.options - 1]!.method : 'GET';
    const given = rest?.[method.param - 1];
    return given ? given.text?.toUpperCase() ?? null : method.fallback;
  };
  const wrappers = new Map<string, Wrapper>();
  // A wrapper of a wrapper needs the inner one first; four rounds cover any chain seen, and a fifth would change nothing.
  for (let round = 0, changed = true; changed && round < 8; round += 1) {
    changed = false;
    for (const [path, head] of heads) for (const wrapper of head.wrappers) {
      const key = id(path, head, wrapper.symbol);
      if (wrappers.has(key)) continue;
      const inner: Wrapper | undefined = wrapper.via === 'fetch' ? { prefix: '', param: 0, method: { options: 1 } } : wrappers.get(world.target(path, head, wrapper.via).slice(1));
      if (!inner || inner.param !== 0) continue;
      wrappers.set(key, { prefix: inner.prefix + wrapper.prefix, param: wrapper.param, method: typeof inner.method === 'object' && inner.method !== null && 'options' in inner.method && inner.method.options === 1 ? wrapper.method : methodFor(inner.method, wrapper.rest) });
      changed = true;
    }
  }
  const byApp = new Map<string, RouteIndex>();
  for (const { app } of world.conventions.origins) byApp.set(app, new RouteIndex(endpoints.filter((endpoint) => endpoint.app === app)));
  for (const [path, head] of heads) {
    const origin = world.conventions.origins.find((entry) => path.startsWith(entry.from));
    if (!origin || world.files.get(path)?.role === 'test') continue;
    const routes = byApp.get(origin.app)!;
    const sent = new Set<string>();
    const later: (() => void)[] = [];
    for (const call of head.urlCalls) {
      let url = call.url;
      let method = call.method;
      let ofSite = (given: string | null): string | null => given;
      if (call.callee !== 'fetch') {
        const wrapper = wrappers.get(world.target(path, head, call.callee).slice(1));
        if (!wrapper || wrapper.param !== 0) continue;
        url = wrapper.prefix + url;
        method = methodFor(wrapper.method, call.rest);
        const { method: rule } = wrapper;
        if (typeof rule === 'string') ofSite = () => rule;
        else if (rule === null || !('options' in rule) || rule.options !== 1) ofSite = () => null;
      }
      const from = id(path, head, call.by);
      const labelOf = (verb: string | null, text: string): string => `${verb ?? '?'} ${text.replaceAll(HOLE, '${}')}`;
      const label = labelOf(method, url);
      if (/^https?:\/\//.test(url)) { push(path, 'requests', from, `P${url.split('/').slice(0, 3).join('/').replaceAll(HOLE, '*')}`, label, call.span); continue; }
      const clean = url.replace(/[?#].*$/, '');
      if (!clean.startsWith('/')) { push(path, 'requests', from, clean.startsWith(HOLE) ? 'Uthe URL is computed' : 'Urelative URL', label, call.span); continue; }
      const bases = computed.get(origin.app) ?? [];
      const reach = (verb: string | null, text: string): [Answer, string | null] => match(routes, verb, text.replace(/[?#].*$/, ''), bases);
      const [answer, reason] = reach(method, clean);
      // A helper whose own URL seems to fit one route says nothing about the path or method that its callers give.
      const open = answer?.[0] === 'U' ? !/no route at this commit matches/.test(answer) : call.sites !== undefined && (method === null || /[^/\u0001]\u0001$/.test(clean));
      if (open) {
        const prefix = url.slice(0, url.length - call.url.length);
        // The URL has a few forms, such as `/answers` and `/answers/:key`. Each one that a route answers is a request.
        const forms = (answer?.[0] === 'U' ? call.alternatives ?? [] : []).map((text) => ({ text: prefix + text, found: reach(method, prefix + text) })).filter(({ found }) => found[0]?.[0] === 'S' && found[1] === null);
        if (forms.length && new Set(forms.map(({ found }) => found[0])).size === forms.length) {
          const total = call.alternatives!.length;
          for (const { text, found } of forms) push(path, 'requests', from, found[0], labelOf(method, text), call.span, `one of ${total} URLs that the source can build here${forms.length < total ? `; ${total - forms.length} of them reach no route` : ''}`);
          continue;
        }
        // The helper around it takes the path or the method, so each of its callers is a request of its own.
        if (call.sites) { later.push(() => {
          for (const site of call.sites!) {
            if (sent.has(site.span.join())) continue;
            const verb = ofSite(site.method);
            const [to, why] = reach(verb, prefix + site.url);
            push(path, 'requests', id(path, head, site.by), to, labelOf(verb, prefix + site.url), site.span, why);
          }
        }); continue; }
      }
      if (answer?.[0] === 'S') sent.add(call.span.join());
      push(path, 'requests', from, answer, label, call.span, reason);
    }
    for (const run of later) run();
  }

  // --- Tables ------------------------------------------------------------

  const tables = new Set<string>();
  const views = new Set<string>();
  for (const head of heads.values()) for (const fact of head.sql) if (fact.object === 'table' && fact.name && (fact.op === 'creates' || fact.note?.startsWith('rename to '))) tables.add((fact.op === 'creates' ? fact.name : fact.note!.slice(10)).toLowerCase()); else if (fact.object === 'view' && fact.op === 'creates' && fact.name) views.add(fact.name.toLowerCase());
  for (const [path, head] of heads) for (const fact of head.sql) {
    const from = fact.by >= 0 && head.symbols[fact.by]!.q !== '<file>' ? id(path, head, fact.by) : path;
    const known = fact.name !== null && (fact.object !== 'table' || tables.has(fact.name.toLowerCase()));
    // A query names a view as it names a table.
    if (!known && fact.object === 'table' && fact.name !== null && fact.op === 'reads' && views.has(fact.name.toLowerCase())) { push(path, 'reads', from, `Sview:${fact.name.toLowerCase()}`, fact.name, fact.span, fact.note ?? null); continue; }
    push(path, fact.op, from, known ? `S${fact.object}:${fact.name!.toLowerCase()}` : fact.name === null ? 'Uthe name is computed' : 'Uno DDL at this commit creates it', fact.name ?? '?', fact.span, fact.note ?? null);
  }

  // --- Keys --------------------------------------------------------------

  for (const [path, head] of heads) {
    // SQLite changes a table by building `x_new` and renaming it, so a key belongs to the name the table ends with.
    const renamed = new Map(head.sql.flatMap((fact): [string, string][] => (fact.op === 'alters' && fact.name && fact.note?.startsWith('rename to ') ? [[fact.name.toLowerCase(), fact.note.slice(10).toLowerCase()]] : [])));
    for (const fact of head.sql) for (const key of fact.keys ?? []) {
      const written = fact.object === 'table' ? fact.name : fact.note?.startsWith('on ') ? fact.note.slice(3) : null;
      if (!written) continue;
      const settled = (name: string): string => renamed.get(name.toLowerCase()) ?? name.toLowerCase();
      const from = `table:${settled(written)}`;
      const reason = renamed.has(written.toLowerCase()) ? `declared on ${written}, which the same file renames` : null;
      const left = `(${key.columns.join(', ')})`;
      if (key.kind === 'unique') { push(path, 'unique', from, `S${from}`, `${left}${key.detail ? ` ${key.detail}` : ''}`, key.span, reason); continue; }
      const target = settled(key.target!);
      push(path, 'foreign-key', from, tables.has(target) ? `Stable:${target}` : 'Uno DDL at this commit creates it', `${left} -> ${target}(${(key.targetColumns ?? []).join(', ')})${key.detail ? ` ${key.detail}` : ''}`, key.span, reason);
    }
  }

  // --- Bindings ----------------------------------------------------------

  const workers: { root: string; config: string; name: string; main: string | null }[] = [];
  for (const [path, head] of heads) {
    if (!head.worker) continue;
    const answer = world.ask(`P\0${posix.join(posix.dirname(path), 'x')}\0./${head.worker.main}`);
    const main = answer[0] === 'F' ? answer.slice(1) : null;
    workers.push({ root: main ? `${posix.dirname(main)}/` : `${posix.dirname(path)}/`, config: path, name: head.worker.name, main });
    push(path, 'binds', path, main ? `F${main}` : 'Uentry module is not at this commit', `main = ${head.worker.main}`, head.worker.span, 'Worker entry module');
    for (const binding of head.bindings) {
      const from = `${path}#${head.symbols[binding.symbol]!.q}`;
      push(path, 'binds', path, `S${from}`, binding.name, binding.span, `${binding.kind}${binding.env ? ` in env.${binding.env}` : ''}`);
      if (!binding.className) continue;
      push(path, 'binds', from, binding.script && binding.script !== head.worker.name ? 'Uclass lives in another Worker script' : main ? world.ask(`X\0${main}\0${binding.className}`).replace(/^[CV]/, 'S') : 'Uentry module is not at this commit', binding.className, binding.span, 'implementing class');
    }
  }
  // Messages: the binding that sends to a queue, then each consumer of that queue in any Worker of this repository.
  const consumers = new Map<string, { path: string; env: string; id: string }[]>();
  for (const [path, head] of heads) if (head.worker) for (const binding of head.bindings) if (binding.kind === 'queue-consumer') consumers.set(binding.name, [...(consumers.get(binding.name) ?? []), { path, env: binding.env, id: `${path}#${head.symbols[binding.symbol]!.q}` }]);
  for (const [path, head] of heads) if (head.worker) for (const binding of head.bindings) {
    const queue = binding.queue ?? binding.deadLetter;
    if (!queue) continue;
    const from = `${path}#${head.symbols[binding.symbol]!.q}`;
    // Within one configuration an environment talks to itself.
    const targets = (consumers.get(queue) ?? []).filter((target) => target.path !== path || target.env === binding.env);
    for (const target of targets) push(path, 'binds', from, `S${target.id}`, queue, binding.span, binding.queue ? 'consumer of the queue' : 'consumer of the dead letter queue');
    if (!targets.length) push(path, 'binds', from, 'Uno Worker configuration at this commit consumes this queue', queue, binding.span);
  }
  // `workflow_run` names a workflow by its title.
  const titles = new Map<string, string[]>();
  for (const [path, head] of heads) if (head.workflow?.name && path.startsWith('.github/workflows/')) titles.set(head.workflow.name, [...(titles.get(head.workflow.name) ?? []), path]);
  for (const [path, head] of heads) for (const { name, span } of head.workflow?.after ?? []) {
    const targets = titles.get(name) ?? [];
    push(path, 'needs', path, targets.length === 1 ? `F${targets[0]!}` : `U${targets.length ? `${targets.length} workflows have` : 'no workflow has'} this name`, name, span, 'workflow_run');
  }
  workers.sort((a, b) => b.root.length - a.root.length || a.config.length - b.config.length || (a.config < b.config ? -1 : 1));
  const imports = new Map<string, string[]>();
  const importsOf = (path: string): string[] => {
    let found = imports.get(path);
    if (!found) imports.set(path, found = (heads.get(path)?.imports ?? []).flatMap((item) => { const answer = item.specifier === null ? '' : world.ask(`M\0${path}\0${item.specifier}`); return answer[0] === 'F' ? [answer.slice(1)] : []; }));
    return found;
  };
  const reach = (starts: string[]): Set<string> => { const seen = new Set(starts); for (const path of seen) for (const next of importsOf(path)) seen.add(next); return seen; };
  /** Files a command starts, also through an npm script of the same repository. */
  const started = (directory: string, command: string, depth = 0): string[] => {
    const inside = (text: string): string => posix.normalize(posix.join(directory || '.', text));
    const files = commandPaths(command).map(inside).filter((path) => world.files.has(path));
    if (depth < 3) for (const match of command.matchAll(/\bnpm(?:\s+--prefix[= ](\S+))?\s+(?:run\s+|(?=test\b))(?:--prefix[= ](\S+)\s+)?([\w:.-]+)/g)) {
      const at = inside(match[1] ?? match[2] ?? '.');
      const script = heads.get(posix.join(at, 'package.json'));
      for (const run of script?.runs ?? []) if (run.by >= 0 && script!.symbols[run.by]!.q === `script:${match[3]}`) files.push(...started(at, run.command, depth + 1));
    }
    return files;
  };
  const jobs = [...heads].filter(([, head]) => head.workflow && head.symbols.length).sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, head]) => {
    const each = head.symbols.map((_, by) => reach(head.runs.filter((run) => run.by === by).flatMap((run) => started(run.cwd, run.command))));
    return { path, head, each };
  });
  const shipped = reach(workers.flatMap((worker) => (worker.main && heads.has(worker.main) ? [worker.main] : [])));
  /** What a Worker's own `Env` type declares, nearest file first. */
  const given = new Map<string, { directory: string; id: string }[]>();
  for (const [path, head] of heads) for (const symbol of head.symbols) if (symbol.kind === 'property' && /^(?:Env|Bindings|__BaseEnv_\w+)\.\w+$/.test(symbol.q) && world.files.get(path)?.role !== 'test') given.set(symbol.name, [...(given.get(symbol.name) ?? []), { directory: `${posix.dirname(path)}/`, id: `${path}#${symbol.q}` }]);
  for (const [path, head] of heads) {
    if (!head.env.length) continue;
    const roots = workers.filter((worker) => path.startsWith(worker.root));
    const own = roots.filter((worker) => worker.root === roots[0]!.root);
    if (!own.length) continue;
    const users = shipped.has(path) ? [] : jobs.flatMap(({ path: workflow, head: file, each }) => each.flatMap((files, by) => (files.has(path) ? [{ workflow, file, by }] : [])));
    const script = users.length > 0 || (!shipped.has(path) && world.files.get(path)?.role === 'tooling');
    for (const use of head.env) {
      const from = id(path, head, use.by);
      if (script) {
        // A script that a workflow runs: its variables come from the workflow and from the runner.
        const targets = new Map<string, Span>();
        for (const { workflow, file, by } of users) for (const set of file.workflow!.sets) if (set.name === use.name && (set.by === by || set.by === -1)) targets.set(set.by < 0 ? `F${workflow}` : `S${workflow}#${file.symbols[set.by]!.q}`, set.span);
        for (const target of [...targets.keys()].sort()) push(path, 'uses-binding', from, target, use.name, use.span, 'set under `env` in a workflow that runs this file');
        // Nobody can set a name that starts like this in a workflow, so the runner gives it.
        const kept = /^(?:GITHUB|RUNNER|ACTIONS)_|^CI$/.test(use.name);
        if (!targets.size) push(path, 'uses-binding', from, kept ? 'Pgithub-actions' : 'Uno workflow that runs this file sets it under `env`', use.name, use.span, kept ? 'a name that GitHub keeps for its runner' : null);
        continue;
      }
      const holder = own.map((worker) => heads.get(worker.config)!.bindings.filter((binding) => binding.name === use.name).sort((a, b) => a.env.length - b.env.length).map((binding) => `${worker.config}#${heads.get(worker.config)!.symbols[binding.symbol]!.q}`)[0]).find(Boolean);
      const near = holder ? undefined : (given.get(use.name) ?? []).filter((item) => item.directory.split('/')[0] === path.split('/')[0]).sort((a, b) => Number(path.startsWith(b.directory)) - Number(path.startsWith(a.directory)) || b.directory.length - a.directory.length || (a.id < b.id ? -1 : 1))[0];
      push(path, 'uses-binding', from, holder ? `S${holder}` : near ? `S${near.id}` : 'Unot declared in the Worker configuration or its `Env` type', use.name, use.span, near ? 'declared in the type only: a secret, or a variable that can be absent' : null);
    }
  }
  return { edges, endpoints, tables: [...tables].sort() };
}

/** Items by the first two segments of their pattern when those are literal, in the order given. */
export class PathIndex<T> {
  private readonly buckets = new Map<string, [number, T][]>();
  private readonly open: [number, T][] = [];
  constructor(items: Iterable<T>, pathOf: (item: T) => string) {
    let place = 0;
    for (const item of items) {
      const [a = '', b = ''] = pathOf(item).split('/').filter(Boolean);
      const entry: [number, T] = [place, item];
      place += 1;
      if (!a || !b || /^[:*]/.test(a) || /^[:*]/.test(b)) { this.open.push(entry); continue; }
      const list = this.buckets.get(`${a}/${b}`);
      if (list) list.push(entry); else this.buckets.set(`${a}/${b}`, [entry]);
    }
  }
  private merged(exact: [number, T][]): T[] { return [...exact, ...this.open].sort((x, y) => x[0] - y[0]).map(([, item]) => item); }
  /** Everything whose pattern is equal to this path, or matches it for sure. The caller still compares each one. */
  surely(path: string): T[] {
    const [a = '', b = ''] = path.split('/').filter(Boolean);
    return this.merged(this.buckets.get(`${a}/${b}`) ?? []);
  }
  /** Everything that could match a URL of the source, where a segment can hold an interpolation. */
  candidates(url: string): T[] {
    const [a = '', b = ''] = url.split('/').filter(Boolean);
    return this.merged(a.includes(HOLE) || b.includes(HOLE) ? [...this.buckets.values()].flat() : this.buckets.get(`${a}/${b}`) ?? []);
  }
}

/** The endpoints of one app, in registration order. */
export class RouteIndex extends PathIndex<Endpoint> {
  constructor(endpoints: Endpoint[]) { super([...endpoints].sort((x, y) => x.seq - y.seq), (endpoint) => endpoint.path); }
}

/** The route a request reaches: the first registered one that surely matches, else the possibilities, stated as such. */
export function match(routes: RouteIndex, method: string | null, url: string, computed: string[]): [Answer, string | null] {
  // An interpolation glued to the end of a segment is nearly always a query string.
  const plain = /[^/\u0001]\u0001$/.test(url) ? url.slice(0, -1) : url;
  const sure = new Set<string>();
  const possible = new Set<string>();
  let elsewhere = false;
  for (const endpoint of routes.candidates(plain)) {
    const level = matchPath(endpoint.path, plain);
    if (!level) continue;
    if (method !== null && endpoint.method !== method && endpoint.method !== 'ALL') { elsewhere = true; continue; }
    (level === 2 ? sure : possible).add(endpoint.route);
    if (level === 2 && method !== null) break;
  }
  if (method !== null && sure.size) return [`S${[...sure][0]!}`, null];
  if (sure.size === 1) return [`S${[...sure][0]!}`, null];
  if (sure.size) return [`Umethod is computed: ${sure.size} routes share the path`, null];
  if (possible.size === 1) return [`S${[...possible][0]!}`, 'the only route an interpolated segment could name'];
  if (possible.size) return [`Uan interpolated segment could name ${possible.size} routes`, null];
  if (computed.some((base) => plain.startsWith(base === '/' ? '/' : `${base}/`))) return ['Uno known route matches, and one under the same prefix has a computed path', null];
  if (plain !== url) {
    // The computed end was no query string, so it may add segments: `/answers${id ? `/${id}` : ''}`.
    const below = new Set(routes.candidates(plain).filter((endpoint) => endpoint.path.startsWith(`${plain}/`) && (method === null || endpoint.method === method)).map((endpoint) => endpoint.route));
    if (below.size === 1) return [`S${[...below][0]!}`, 'the only route that the computed end of the URL could name'];
    return [`Uthe end of the URL is computed${below.size ? ` and could name ${below.size} routes` : ''}`, null];
  }
  return [elsewhere ? 'Uthe path exists but not for this method' : 'Uno route at this commit matches', null];
}
