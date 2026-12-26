import type { Handler } from 'hono';
import type { Env } from '../env.ts';

export const csrfMiddleware = (): Handler<Env> => async (c, next) => {
  if (c.req.header('x-csrf') !== 'match') return c.json({ code: 'csrf_mismatch' }, 403);
  await next();
  return undefined;
};
