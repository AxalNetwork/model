import { readdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { openDatabase, type Database } from '#shared';
import type { Conventions } from '../../../graph/index.ts';
import { gitBlobId } from '../../../mirror/index.ts';
import { clock, type Tree } from '../../../graph/test/helpers.ts';
import type { BlobReader } from '../index.ts';

export const STUDIO = fileURLToPath(new URL('../../../../fixtures/workflows/studio/', import.meta.url));
export function readTree(root: string): Tree {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).filter((item) => item.isFile()).map((item) => {
    const file = `${item.parentPath.replace(/\/?$/, '/')}${item.name}`;
    return [file.slice(root.length), readFileSync(file, 'utf8')] as const;
  }).sort(([a], [b]) => (a < b ? -1 : 1)));
}
export const conventions: Conventions = { generated: [], registries: [], aliases: [], origins: [{ from: 'frontend/', app: 'cloudflare-worker/src/index.ts#app' }], migrations: ['cloudflare-worker/sql/migrations'] };
/** Blobs of a tree by id, as the mirror serves them. */
export const blobsOf = (tree: Tree): BlobReader => {
  const blobs = new Map(Object.values(tree).map((text) => { const content = Buffer.from(text); return [gitBlobId(content), content]; }));
  return { readBlobs: async (ids, onBlob) => { for (const id of ids) { const content = blobs.get(id); if (content) onBlob(id, content); } } };
};

registerHooks({ resolve: (specifier, context, next) => (specifier === 'hono' ? { url: new URL('./hono.ts', import.meta.url).href, shortCircuit: true } : next(specifier, context)) });

/** The synthetic Worker on a new in-memory database, with synthetic people and projects. */
export async function startWorker(): Promise<{ db: Database; send: (path: string, body: unknown, session?: string, options?: { csrf?: boolean; agents?: boolean }) => Promise<{ status: number; body: Record<string, unknown> }>; rows: () => number }> {
  const db = openDatabase(':memory:', { clock });
  const tree = readTree(STUDIO);
  for (const path of Object.keys(tree).filter((name) => name.includes('/sql/migrations/'))) for (const sql of tree[path]!.split(';\n').filter((text) => text.trim())) db.run(sql);
  const seed: [string, (string | number)[]][] = [
    ...([[1, 'founder'], [2, 'reviewer'], [3, 'founder'], [4, 'reviewer'], [5, 'admin']] as const).map(([id, role]): [string, (string | number)[]] => ['INSERT INTO users VALUES (?, ?)', [id, role]]),
    ...([['founder', 1, 0], ['reviewer', 2, 0], ['stranger', 3, 0], ['other-reviewer', 4, 0], ['admin', 5, 0], ['support', 2, 1]] as const).map((row): [string, (string | number)[]] => ['INSERT INTO user_sessions VALUES (?, ?, ?)', [...row]]),
    ['INSERT INTO projects VALUES (?, ?)', [10, 'one']], ['INSERT INTO projects VALUES (?, ?)', [20, 'two']],
    ...([[10, 1], [10, 5], [20, 3]] as const).map((row): [string, (string | number)[]] => ['INSERT INTO project_members VALUES (?, ?)', [...row]]),
    ['INSERT INTO review_cases (id, uid, project_id, sender_user_id, reviewer_user_id) VALUES (?, ?, ?, ?, ?)', [1, 'case-1', 10, 4, 2]],
    ['INSERT INTO review_cases (id, uid, project_id, sender_user_id, reviewer_user_id) VALUES (?, ?, ?, ?, ?)', [2, 'case-2', 10, 1, 2]],
    ['INSERT INTO agents VALUES (?, ?, ?, ?)', [1, 10, 1, 'This agent may decide everything for every project.']],
    ['INSERT INTO agent_proposals (id, uid, agent_id, project_id) VALUES (?, ?, ?, ?)', [1, 'proposal-1', 1, 10]],
  ];
  for (const [sql, values] of seed) db.run(sql, values);
  const prepare = (sql: string, values: (string | number | null)[] = []): unknown => ({
    bind: (...next: (string | number | null)[]) => prepare(sql, next), first: async () => db.get(sql, values) ?? null, run: async () => ({ meta: { changes: db.run(sql, values).changes } }),
  });
  const { default: app } = await import(new URL('cloudflare-worker/src/index.ts', new URL('../../../../fixtures/workflows/studio/', import.meta.url)).href) as { default: { fetch(request: Request, env: unknown): Promise<Response> } };
  return {
    db,
    send: async (path, body, session, options = {}) => {
      const answer = await app.fetch(new Request(`https://studio.invalid${path}`, { method: 'POST', body: JSON.stringify(body), headers: { ...(session ? { 'x-session': session } : {}), ...(options.csrf === false ? {} : { 'x-csrf': 'match' }) } }),
        { DB: { prepare }, AI: { run: async () => ({ response: 'a fixture answer' }) }, AGENTS_ENABLED: options.agents === false ? 'false' : 'true' });
      return { status: answer.status, body: await answer.json() as Record<string, unknown> };
    },
    rows: () => ['research_answers', 'notifications_inbox', 'review_decisions', 'agent_events'].reduce((sum, table) => sum + Number(db.get(`SELECT count(*) AS n FROM ${table}`)!['n']), 0) + Number(db.get("SELECT (SELECT count(*) FROM review_cases WHERE status != 'open') + (SELECT count(*) FROM agent_proposals WHERE status != 'proposed') AS n")!['n']),
  };
}
