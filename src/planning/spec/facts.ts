/** Repository facts read from one code graph and the manifest it was built from. Reads only. */
import { AxalError } from '#shared';
import { SOURCE_REF_SCHEMA, compare, type ChangedPath, type Manifest, type ManifestEntry, type SourceRef } from '../../mirror/index.ts';
import type { Graph, QueryResult } from '../../graph/index.ts';
import type { FileFact, Gap, Lookup, RepositoryFacts, RouteFact } from './contract.ts';

const LIMIT = 50;
const gapsOf = (result: Pick<QueryResult<never>, 'gaps'>): Gap[] => result.gaps.map(({ reason, count }) => ({ reason, count }));

/** Text of a file at the pinned commit, or null when it was not admitted. */
export type ReadText = (path: string) => string | null;

/** Reads the admitted files among `paths` once. */
export async function preload(manifest: Manifest, source: { readBlobs(ids: string[], onBlob: (id: string, content: Buffer) => void): Promise<void> }, paths: (path: string) => boolean): Promise<ReadText> {
  const wanted = manifest.entries.filter((entry) => entry.contentSha256 !== null && paths(entry.path));
  const blobs = new Map<string, string>();
  await source.readBlobs([...new Set(wanted.map((entry) => entry.blob))], (id, content) => { blobs.set(id, content.toString('utf8')); });
  const texts = new Map(wanted.map((entry) => [entry.path, blobs.get(entry.blob)]));
  return (path) => texts.get(path) ?? null;
}

export function spanRef(manifest: Pick<Manifest, 'repository' | 'commit'>, entry: Pick<ManifestEntry, 'path' | 'blob'>, text: string, start: number, end: number): SourceRef {
  const line = (at: number): number => text.slice(0, at).split('\n').length;
  return { schemaVersion: SOURCE_REF_SCHEMA, repository: manifest.repository, commit: manifest.commit, path: entry.path, blob: entry.blob, startLine: line(start), endLine: line(Math.max(start, end - 1)), startByte: Buffer.byteLength(text.slice(0, start)), endByte: Buffer.byteLength(text.slice(0, end)) };
}

export function graphFacts(options: { graph: Graph; manifest: Manifest; read: ReadText; changes?: readonly ChangedPath[]; guards?: RepositoryFacts['guards'] }): RepositoryFacts {
  const { graph, manifest, read } = options;
  graph.at(manifest.commit);
  if (graph.info().manifestDigest !== manifest.digest) throw new AxalError('PLAN_FACTS_MISMATCH', 'the graph was built from another manifest');
  const entries = new Map(manifest.entries.map((entry) => [entry.path, entry]));
  const moves = new Map((options.changes ?? []).filter((change) => change.kind === 'renamed' && change.from !== null).map((change) => [change.from!, change.path]));
  const deleted = new Set((options.changes ?? []).filter((change) => change.kind === 'deleted').map((change) => change.path));
  const whole = (entry: ManifestEntry): SourceRef => ({ schemaVersion: SOURCE_REF_SCHEMA, repository: manifest.repository, commit: manifest.commit, path: entry.path, blob: entry.blob, startLine: 1, endLine: 1, startByte: 0, endByte: 0 });
  const fact = (entry: ManifestEntry): FileFact => ({ path: entry.path, status: entry.status, role: entry.role, language: entry.language, indexed: entry.contentSha256 !== null, ref: whole(entry) });
  const known = (paths: string[]): string[] => paths.filter((path) => entries.has(path));
  // Path words are indexed once, so a search does not read every path again.
  let words: Map<string, string[]> | null = null;
  const index = (): Map<string, string[]> => {
    if (words) return words;
    words = new Map();
    for (const entry of manifest.entries) {
      if (entry.contentSha256 === null || entry.role === 'test' || !['production', 'staged', 'preview'].includes(entry.status)) continue;
      for (const word of new Set(pathWords(entry.path))) { const list = words.get(word); if (list) list.push(entry.path); else words.set(word, [entry.path]); }
    }
    return words;
  };
  let names: Map<string, string[]> | null = null;
  const facts: RepositoryFacts = {
    repository: manifest.repository, commit: manifest.commit,
    file: (path) => { const entry = entries.get(path); return entry ? fact(entry) : null; },
    named(name) {
      if (!names) { names = new Map(); for (const entry of manifest.entries) { const last = entry.path.split('/').at(-1)!; const list = names.get(last); if (list) list.push(entry.path); else names.set(last, [entry.path]); } }
      return [...(names.get(name) ?? [])];
    },
    movedTo(path) {
      const seen = new Set<string>();
      let at = path;
      while (!entries.has(at)) { const next = moves.get(at); if (next === undefined || seen.has(at)) return null; seen.add(at); at = next; }
      return at === path ? null : at;
    },
    wasDeleted: (path) => !entries.has(path) && deleted.has(path),
    symbol(name) {
      const found = graph.definition({ name, limit: 20 });
      return { hits: found.results.map((node) => ({ id: node.id, label: `${node.kind} ${node.qualifiedName}`, status: node.status, ref: node.ref })), gaps: gapsOf(found), truncated: found.truncated };
    },
    route(method, path) {
      const hits: RouteFact[] = [];
      let gaps: Gap[] = [];
      let truncated = false;
      let otherMethods = false;
      for (const verb of method ? [method] : ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        const found = graph.route(verb, path);
        gaps = gapsOf(found);
        truncated ||= found.truncated;
        otherMethods ||= found.gaps.some((gap) => gap.reason.startsWith('the path answers'));
        for (const hit of found.results) if (!hits.some((other) => other.ref.path === hit.route.ref.path && other.ref.startByte === hit.route.ref.startByte)) hits.push({ method: verb, path, status: hit.route.status, ref: hit.route.ref, handlers: hit.handlers.map((edge) => edge.ref), callers: hit.callers.map((edge) => edge.ref).slice(0, LIMIT) });
      }
      return { hits, gaps, truncated, otherMethods };
    },
    table(name) {
      const found = graph.tableHistory(name);
      const schema = found.results.filter((edge) => ['creates', 'alters', 'drops'].includes(edge.kind)).map((edge) => ({ change: edge.kind, ref: edge.ref }));
      const uses = found.results.filter((edge) => edge.kind === 'reads' || edge.kind === 'writes').map((edge) => ({ mode: edge.kind as 'reads' | 'writes', ref: edge.ref }));
      return { found: found.results.length ? { schema, uses } : null, gaps: [...gapsOf(found), ...(found.truncated ? [{ reason: 'more uses than one answer holds', count: 1 }] : [])] };
    },
    impact(paths) {
      const list = known(paths);
      if (!list.length) return { hits: [], gaps: [], truncated: false };
      const found = graph.impactedFiles(list, 2);
      return { hits: found.results.filter((file) => file.distance > 0).map(({ path, status, distance }) => ({ path, status, distance })), gaps: gapsOf(found), truncated: found.truncated };
    },
    tests(paths) {
      const list = known(paths);
      if (!list.length) return { hits: [], gaps: [], truncated: false };
      const found = graph.applicableTests(list, 3);
      return { hits: found.results.map(({ path, distance, ref }) => ({ path, distance, ref })), gaps: gapsOf(found), truncated: found.truncated };
    },
    decisions(path) {
      if (!entries.has(path)) return [];
      const found = graph.decisions(path).results;
      const replaced = new Set(found.filter((edge) => edge.kind === 'supersedes').map((edge) => edge.to));
      const out = new Map<string, { id: string; replaced: boolean; ref: SourceRef }>();
      for (const edge of found) {
        const decision = edge.kind === 'decides' ? edge.from : edge.kind === 'cites' ? edge.to : null;
        if (decision && !out.has(decision)) out.set(decision, { id: decision, replaced: replaced.has(decision), ref: edge.ref });
      }
      return [...out.values()].sort((a, b) => compare(a.id, b.id));
    },
    pathsWith(wanted, limit) {
      const lists = [...new Set(wanted)].map((word) => index().get(word) ?? []).sort((a, b) => a.length - b.length);
      if (!lists.length) return [];
      const rest = lists.slice(1).map((list) => new Set(list));
      return lists[0]!.filter((path) => rest.every((set) => set.has(path))).sort((a, b) => a.length - b.length || compare(a, b)).slice(0, limit).map((path) => fact(entries.get(path)!));
    },
    packages(name) {
      const out: { path: string; range: string; ref: SourceRef }[] = [];
      for (const entry of manifest.entries) {
        if (!/(?:^|\/)package\.json$/.test(entry.path)) continue;
        const text = read(entry.path);
        if (text === null) continue;
        let parsed: Record<string, unknown>;
        try { const value: unknown = JSON.parse(text); if (!value || typeof value !== 'object') continue; parsed = value as Record<string, unknown>; } catch { continue; }
        for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
          const list = parsed[field];
          if (!list || typeof list !== 'object' || !Object.hasOwn(list, name)) continue;
          const range = (list as Record<string, unknown>)[name];
          const at = text.indexOf(JSON.stringify(name), Math.max(0, text.indexOf(`"${field}"`)));
          if (typeof range === 'string') out.push({ path: entry.path, range, ref: spanRef(manifest, entry, text, Math.max(0, at), Math.max(0, at) + name.length + 2) });
        }
      }
      return out;
    },
  };
  if (options.guards) facts.guards = options.guards;
  return facts;
}

/** `researchAsk.ts` and `research_ask` give the same words. */
export const pathWords = (path: string): string[] => path.replace(/\.[a-z0-9]{1,6}$/i, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 2).map(singular);
export const singular = (word: string): string => (word.length > 4 && word.endsWith('ies') ? `${word.slice(0, -3)}y` : word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word);
export type { Lookup };
