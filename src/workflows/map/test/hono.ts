/** A small stand-in for Hono, enough to run the synthetic Worker. It matches in registration order, as Hono does. */
type Context = { env: unknown; req: { param(name: string): string; header(name: string): string | undefined; json(): Promise<unknown> }; json(body: unknown, status?: number): Response };
type Handler = (c: Context, next: () => Promise<void>) => Response | void | Promise<Response | void>;
interface Entry { method: string | null; path: string; handler: Handler }

function match(pattern: string, path: string): Record<string, string> | null {
  const [want, have] = [pattern.split('/').filter(Boolean), path.split('/').filter(Boolean)];
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i += 1) {
    if (want[i] === '*') return params;
    if (have[i] === undefined) return null;
    if (want[i]!.startsWith(':')) params[want[i]!.slice(1)] = decodeURIComponent(have[i]!);
    else if (want[i] !== have[i]) return null;
  }
  return want.length === have.length ? params : null;
}

export class Hono {
  entries: Entry[] = [];
  private failed: ((error: Error, c: Context) => Response) | null = null;
  use(path: string, handler: Handler): this { this.entries.push({ method: null, path, handler }); return this; }
  get(path: string, handler: Handler): this { this.entries.push({ method: 'GET', path, handler }); return this; }
  post(path: string, handler: Handler): this { this.entries.push({ method: 'POST', path, handler }); return this; }
  route(path: string, app: Hono): this { for (const entry of app.entries) this.entries.push({ ...entry, path: `${path}${entry.path}` }); return this; }
  onError(handler: (error: Error, c: Context) => Response): this { this.failed = handler; return this; }
  async fetch(request: Request, env: unknown): Promise<Response> {
    const { pathname } = new URL(request.url);
    const list = this.entries.flatMap((entry) => { const params = entry.method === null || entry.method === request.method ? match(entry.path, pathname) : null; return params ? [{ entry, params }] : []; });
    const context = (params: Record<string, string>): Context => ({
      env, req: { param: (name) => params[name] ?? '', header: (name) => request.headers.get(name) ?? undefined, json: () => request.json() },
      json: (body, status = 200) => Response.json(body, { status }),
    });
    const run = async (at: number): Promise<Response> => {
      const item = list[at];
      if (!item) return Response.json({ code: 'no_route' }, { status: 404 });
      let later: Response | undefined;
      const answer = await item.entry.handler(context(item.params), async () => { later = await run(at + 1); });
      return answer ?? later ?? Response.json({ code: 'no_answer' }, { status: 500 });
    };
    try { return await run(0); } catch (error) { if (this.failed) return this.failed(error as Error, context({})); throw error; }
  }
}
