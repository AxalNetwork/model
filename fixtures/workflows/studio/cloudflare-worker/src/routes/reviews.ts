import { Hono, type Context } from 'hono';
import { requireAuth } from '../auth.ts';
import type { Env } from '../env.ts';
import { notify } from '../services/notify.ts';
import { caseFor, decisionByRequest, recordDecision } from '../services/reviews.ts';

const reviews = new Hono<Env>();
const bad = (c: Context<Env>, code: string): Response => c.json({ code }, 400);
/** Journey 2: the reviewer accepts or returns a case, once. */
reviews.post('/:case/decision', async (c) => {
  const user = await requireAuth(c);
  if (user.support_session) return c.json({ code: 'support_read_only' }, 403);
  if (user.role !== 'reviewer') return c.json({ code: 'reviewer_required' }, 403);
  const row = await caseFor(c.env, c.req.param('case'), user);
  if (!row) return c.json({ code: 'case_not_found' }, 404);
  const body = await c.req.json();
  const { kind, request_id: requestId } = body;
  if (kind !== 'accept' && kind !== 'return') return bad(c, 'kind_invalid');
  if (typeof requestId !== 'string') return bad(c, 'request_id_required');
  const earlier = await decisionByRequest(c.env, user, requestId);
  if (earlier) return earlier.case_id === row.id && earlier.kind === kind ? c.json({ ok: true, replay: true }) : c.json({ code: 'request_id_reused' }, 409);
  if (row.reviewer_user_id !== user.id) return c.json({ code: 'not_the_reviewer' }, 403);
  if (!(await recordDecision(c.env, row, user, kind, requestId))) return c.json({ code: 'case_changed' }, 409);
  await notify(c.env, row.sender_user_id, 'The case has a decision.');
  return c.json({ ok: true, replay: false });
});
export default reviews;
