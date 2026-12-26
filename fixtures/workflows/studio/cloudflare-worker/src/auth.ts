import type { Context } from 'hono';
import type { Env, User } from './env.ts';

export async function currentUser(c: Context<Env>): Promise<User | null> {
  const token = c.req.header('x-session');
  if (!token) return null;
  return c.env.DB.prepare('SELECT u.id, u.role, s.support_session FROM user_sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?').bind(token).first<User>();
}
export async function requireAuth(c: Context<Env>): Promise<User> {
  const user = await currentUser(c);
  if (!user) throw new Error('Unauthorized');
  return user;
}
