import { AxalError, digestOf, type Sha256Digest } from '#shared';
import { requireMinted, scopeModels } from './authority.ts';
import type { BenchOptions, BenchPlan } from './harness.ts';
import { RETRIEVAL_SET, RETRIEVAL_TIMEOUT_MS, type RetrievalSet } from './retrieval.ts';
import { suiteDigest } from './workload.ts';

/** The plan, the cases and the search questions together. A changed case is a changed plan. */
export const benchPlanDigest = (plan: BenchPlan): Sha256Digest => digestOf([plan, suiteDigest(), RETRIEVAL_SET, RETRIEVAL_TIMEOUT_MS]);

/** Compares what is about to run with the verified approval, once more and from the harness's own inputs. */
export function requireCovered(o: Pick<BenchOptions, 'authority' | 'subjects' | 'loaded' | 'machine' | 'taskId' | 'sample' | 'startBuild'> & { plan?: BenchPlan; seed?: string; set?: RetrievalSet; timeoutMs?: number }): void {
  const a = o.authority;
  if (!a) return;
  requireMinted(a);
  const stop = (code: string): never => { throw new AxalError(code, 'the approval does not cover this run'); };
  const now = a.refusal();
  if (now) stop(now);
  if (a.scope.purpose !== 'hardware_benchmark') stop('PURPOSE_MISMATCH');
  if (!o.plan || (o.seed !== undefined && o.seed !== o.plan.seed) || o.set !== undefined || o.timeoutMs !== undefined || benchPlanDigest(o.plan) !== a.scope.planDigest) stop('PLAN_CHANGED');
  if (o.machine.profile !== a.scope.hardware.profile || o.sample().totalBytes !== a.scope.hardware.totalBytes) stop('HARDWARE_MISMATCH');
  const all = o.loaded ?? o.subjects;
  if (digestOf(scopeModels(all.map((s) => s.entry))) !== digestOf(a.scope.models) || !o.subjects.every((s) => all.some((x) => x.adapter === s.adapter && digestOf(x.entry) === digestOf(s.entry)))) stop('MODEL_MISMATCH');
  if (o.startBuild && a.scope.buildDigest === null) stop('BUILD_CHANGED');
  if (o.taskId !== a.reference.taskId) stop('SCOPE_MISMATCH');
}
