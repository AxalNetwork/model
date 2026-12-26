import { Hono } from 'hono';
import type { Env } from './env.ts';
import { csrfMiddleware } from './middleware/csrf.ts';
import agents from './routes/agents.ts';
import research from './routes/research.ts';
import reviews from './routes/reviews.ts';
import { AUTH_ERROR_STATUSES } from './util/authErrors.ts';

const app = new Hono<Env>();
app.use('/api/*', csrfMiddleware());
app.route('/api/research', research);
app.route('/api/reviews', reviews);
app.route('/api/agents', agents);
app.onError((error, c) => c.json({ code: error.message }, AUTH_ERROR_STATUSES[error.message] ?? 500));
export default app;
