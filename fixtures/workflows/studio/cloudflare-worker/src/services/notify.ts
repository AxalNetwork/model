import type { Env } from '../env.ts';

export async function notify(env: Env, userId: number, body: string): Promise<void> {
  await env.DB.prepare('INSERT INTO notifications_inbox (user_id, body) VALUES (?, ?)').bind(userId, body).run();
}
