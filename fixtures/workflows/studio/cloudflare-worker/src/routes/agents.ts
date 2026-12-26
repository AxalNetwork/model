import { Hono } from 'hono';
import { requireAuth } from '../auth.ts';
import type { Env } from '../env.ts';
import { canReadProject } from '../services/access.ts';
import { decideProposal, proposalByUid } from '../services/agents.ts';

const agents = new Hono<Env>();
const enabled = (env: Env): boolean => env.AGENTS_ENABLED === 'true';
/** Journey 3: the agent's sponsor decides what it proposed for a project. */
agents.post('/queue/:proposal/decide', async (c) => {
  if (!enabled(c.env)) return c.json({ code: 'agents_off' }, 404);
  const user = await requireAuth(c);
  const row = await proposalByUid(c.env, c.req.param('proposal'));
  if (!row) return c.json({ code: 'proposal_not_found' }, 404);
  if (!(await canReadProject(c.env, row.project_id, user))) return c.json({ code: 'not_member' }, 403);
  const sponsor = row.sponsor_user_id === user.id;
  if (!sponsor) return c.json({ code: 'not_the_sponsor' }, 403);
  const { decision } = await c.req.json();
  if (decision !== 'accept' && decision !== 'reject') return c.json({ code: 'decision_invalid' }, 400);
  if (!(await decideProposal(c.env, row, user, decision))) return c.json({ code: 'not_open' }, 409);
  await c.env.DB.prepare('INSERT INTO agent_events (proposal_id, actor_user_id, kind) VALUES (?, ?, ?)').bind(row.id, user.id, decision).run();
  return c.json({ ok: true });
});
export default agents;
