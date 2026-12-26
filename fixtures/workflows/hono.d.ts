/** The part of Hono the synthetic Worker uses. Its code runs against `src/workflows/map/test/hono.ts`. */
declare module 'hono' {
  export interface Context<E = unknown> {
    env: E;
    req: { param(name: string): string; header(name: string): string | undefined; json(): Promise<Record<string, unknown>> };
    json(body: unknown, status?: number): Response;
  }
  export type Next = () => Promise<void>;
  export type Handler<E> = (c: Context<E>, next: Next) => Response | void | Promise<Response | void>;
  export class Hono<E = unknown> {
    use(pattern: string, handler: Handler<E>): this;
    get(path: string, handler: Handler<E>): this;
    post(path: string, handler: Handler<E>): this;
    route(path: string, app: Hono<E>): this;
    onError(handler: (error: Error, c: Context<E>) => Response): this;
    fetch(request: Request, env: E): Promise<Response>;
  }
}
