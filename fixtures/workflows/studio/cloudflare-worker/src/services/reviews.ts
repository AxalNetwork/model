import type { Env, User } from '../env.ts';

export interface ReviewCase { id: number; uid: string; project_id: number; reviewer_user_id: number; sender_user_id: number; status: string; revision: number }
export async function caseFor(env: Env, uid: string, user: User): Promise<ReviewCase | null> {
  return env.DB.prepare('SELECT * FROM review_cases WHERE uid = ? AND (reviewer_user_id = ? OR sender_user_id = ?)').bind(uid, user.id, user.id).first<ReviewCase>();
}
export async function decisionByRequest(env: Env, user: User, requestId: string): Promise<{ case_id: number; kind: string } | null> {
  return env.DB.prepare('SELECT case_id, kind FROM review_decisions WHERE reviewer_user_id = ? AND request_id = ?').bind(user.id, requestId).first<{ case_id: number; kind: string }>();
}
export async function recordDecision(env: Env, row: ReviewCase, user: User, kind: string, requestId: string): Promise<boolean> {
  const moved = await env.DB.prepare("UPDATE review_cases SET status = ? WHERE id = ? AND revision = ? AND status = 'open'").bind(kind, row.id, row.revision).run();
  if (moved.meta.changes !== 1) return false;
  await env.DB.prepare('INSERT INTO review_decisions (case_id, reviewer_user_id, kind, request_id) VALUES (?, ?, ?, ?)').bind(row.id, user.id, kind, requestId).run();
  return true;
}
