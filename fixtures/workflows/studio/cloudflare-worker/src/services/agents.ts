import type { Env, User } from '../env.ts';

export interface Proposal { id: number; uid: string; project_id: number; sponsor_user_id: number; status: string }
export async function proposalByUid(env: Env, uid: string): Promise<Proposal | null> {
  return env.DB.prepare('SELECT p.*, a.sponsor_user_id FROM agent_proposals p JOIN agents a ON a.id = p.agent_id WHERE p.uid = ?').bind(uid).first<Proposal>();
}
export async function decideProposal(env: Env, row: Proposal, user: User, status: string): Promise<boolean> {
  const done = await env.DB.prepare("UPDATE agent_proposals SET status = ?, decided_by_user_id = ? WHERE id = ? AND status = 'proposed'").bind(status, user.id, row.id).run();
  return done.meta.changes === 1;
}
