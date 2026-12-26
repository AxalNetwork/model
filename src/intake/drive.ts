import { IntakeError } from './canonical.ts';
import type { Scope } from './provenance.ts';
import type { Observation } from './types.ts';

export type FetchLike = (url: string, init: { method: 'GET'; headers: Record<string, string>; redirect: 'error'; signal?: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> }>;

const HOSTS = new Set(['www.googleapis.com', 'docs.googleapis.com', 'sheets.googleapis.com']);
const ID = /^[\w-]{10,}$/;
const FOLDER = 'application/vnd.google-apps.folder';
const SHORTCUT = 'application/vnd.google-apps.shortcut';

/** Google said no, or the grant is missing. Callers report this; they never fall back to another route. */
export class DriveAccessError extends Error {
  readonly status: number;
  constructor(status: number) { super(status ? `Drive read refused with status ${status}` : 'Drive could not be reached'); this.status = status; }
}

/** A line that is down, a timeout or a broken transfer is about the origin, not about one file. Status 0 stands for that. */
async function reach<T>(f: () => Promise<T>): Promise<T> { try { return await f(); } catch { throw new DriveAccessError(0); } }

/** GET only, three hosts only, no redirects. There is no method here that could change Drive. */
export class GoogleReader {
  readonly #token: () => string;
  readonly #fetch: FetchLike;
  constructor(token: () => string, fetcher: FetchLike = fetch as unknown as FetchLike) { this.#token = token; this.#fetch = fetcher; }

  async #get(url: URL) {
    if (url.protocol !== 'https:' || !HOSTS.has(url.hostname)) throw new IntakeError('host is not on the read allowlist');
    const res = await reach(() => this.#fetch(url.href, { method: 'GET', headers: { authorization: `Bearer ${this.#token()}` }, redirect: 'error', signal: AbortSignal.timeout(30_000) }));
    if (!res.ok) throw new DriveAccessError(res.status);
    return res;
  }
  async json(url: URL): Promise<any> { return JSON.parse(await this.#get(url).then((r) => reach(() => r.text()))); }
  async bytes(url: URL): Promise<Uint8Array> { const r = await this.#get(url), b: ArrayBuffer = await reach(() => r.arrayBuffer()); return new Uint8Array(b); }

  /** Every folder above this one that the grant can see, nearest first. */
  async ancestors(folderId: string): Promise<string[]> {
    const seen = new Set<string>();
    for (let next = [folderId]; next.length;) {
      const id = next.shift()!;
      if (!ID.test(id)) throw new IntakeError('bad folder id');
      const { parents = [] } = await this.json(new URL(`https://www.googleapis.com/drive/v3/files/${id}?supportsAllDrives=true&fields=parents`));
      for (const p of parents as string[]) if (!seen.has(p)) { seen.add(p); next.push(p); }
    }
    return [...seen];
  }
  async listFolder(folderId: string): Promise<DriveFile[]> {
    if (!ID.test(folderId)) throw new IntakeError('bad folder id');
    const out: DriveFile[] = [];
    const tokens = new Set<string>();
    for (let page: string | undefined = ''; page !== undefined;) {
      const url = new URL('https://www.googleapis.com/drive/v3/files');
      url.search = String(new URLSearchParams({ q: `'${folderId}' in parents`, pageSize: '1000', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', fields: 'nextPageToken,incompleteSearch,files(id,name,mimeType,trashed,version,headRevisionId,modifiedTime,sha256Checksum)', ...(page ? { pageToken: page } : {}) }));
      const body = await this.json(url);
      if (body.incompleteSearch) throw new IntakeError('Drive returned an incomplete listing');
      out.push(...(body.files ?? []));
      page = body.nextPageToken;
      if (page) { if (tokens.has(page)) throw new IntakeError('Drive repeated a page token'); tokens.add(page); }
    }
    return out;
  }
}
export type DriveFile = { id: string; name: string; mimeType: string; trashed?: boolean; version?: string; headRevisionId?: string; modifiedTime?: string; sha256Checksum?: string };

/** Binary files have a head revision. Google-native files do not, so their version counter and modified time are pinned. */
export const revisionOf = (f: DriveFile): string => f.headRevisionId ?? (f.version && f.modifiedTime ? `v${f.version}@${f.modifiedTime}` : '');

/**
 * Metadata for every file under the approved folders. Excluded folders are not opened.
 * Shortcuts are recorded and never followed: what they point at is either in scope by itself or not wanted.
 */
export async function walkApproved(reader: Pick<GoogleReader, 'listFolder' | 'ancestors'>, scope: Scope, capturedAt: string, maxFiles = 20_000): Promise<Observation[]> {
  const out = new Map<string, Observation>();
  const visited = new Set<string>();
  // An approved folder that sits under an excluded one is a contradiction in the scope, and a person has to settle it.
  if (scope.excludedFolders.length) for (const f of scope.approvedFolders) if ((await reader.ancestors(f)).some((p) => scope.excludedFolders.includes(p))) throw new IntakeError('an approved folder lies inside an excluded folder');
  const queue = scope.approvedFolders.filter((f) => !scope.excludedFolders.includes(f)).map((id) => ({ id, chain: [id] }));
  for (let at = queue.shift(); at; at = queue.shift()) {
    if (visited.has(at.id)) continue;
    visited.add(at.id);
    for (const f of await reader.listFolder(at.id)) {
      if (f.mimeType === FOLDER) {
        if (!f.trashed && !scope.excludedFolders.includes(f.id)) queue.push({ id: f.id, chain: [f.id, ...at.chain] });
        continue;
      }
      if (out.size >= maxFiles) throw new IntakeError('file limit reached before the walk finished');
      out.set(f.id, { locator: `drive:${f.id}`, revision: revisionOf(f), ...(f.modifiedTime ? { modifiedTime: f.modifiedTime } : {}), ...(f.sha256Checksum ? { contentDigest: `sha256:${f.sha256Checksum}` } : {}), mimeType: f.mimeType, parents: at.chain, isShortcut: f.mimeType === SHORTCUT, trashed: !!f.trashed, capturedAt });
    }
  }
  return [...out.values()];
}
