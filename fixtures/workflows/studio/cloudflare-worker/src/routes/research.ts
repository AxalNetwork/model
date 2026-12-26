import { Hono } from 'hono';
import { requireAuth } from '../auth.ts';
import type { Env } from '../env.ts';
import { canReadProject } from '../services/access.ts';

const research = new Hono<Env>();
/** Journey 1: a member asks a question about a project's sources. */
research.post('/:project/ask', async (c) => {
  const user = await requireAuth(c);
  const projectId = Number(c.req.param('project'));
  if (!(await canReadProject(c.env, projectId, user))) return c.json({ code: 'project_not_found' }, 404);
  const body = await c.req.json();
  const question = typeof body['question'] === 'string' ? body['question'].trim() : '';
  if (!question) return c.json({ code: 'question_required' }, 400);
  const answer = await c.env.AI.run('fixture-model', { question });
  await c.env.DB.prepare('INSERT INTO research_answers (project_id, owner_user_id, question, answer) VALUES (?, ?, ?, ?)').bind(projectId, user.id, question, answer.response).run();
  return c.json({ answer: answer.response });
});
export default research;
