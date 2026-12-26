import type { Env, User } from '../env.ts';

export async function canReadProject(env: Env, projectId: number, user: User): Promise<boolean> {
  const row = await env.DB.prepare('SELECT 1 AS yes FROM project_members WHERE project_id = ? AND user_id = ?').bind(projectId, user.id).first<{ yes: number }>();
  return row !== null;
}
