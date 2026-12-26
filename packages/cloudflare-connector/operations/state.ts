import { AxalError, digestOf } from '#shared';
import type { Difference, Json, Step, WorkerState } from './contract.ts';

/** Cloudflare can only deploy the 100 newest versions. */
export const DEPLOYABLE_VERSIONS = 100;

/** What serves traffic and holds data. Uploaded versions that serve nobody are left out, so they can stay behind after a recovery. */
export function live(state: WorkerState): Json {
  const serving = state.live.filter((l) => l.percentage > 0);
  return {
    live: serving.map((l) => ({ artifact: l.artifact, percentage: l.percentage, version: version(state, l.artifact.digest) as unknown as Json })).sort((a, b) => (a.artifact.digest < b.artifact.digest ? -1 : 1)),
    routes: [...state.routes].sort(), queues: state.queues as unknown as Json, storage: [...state.storage].sort(),
  };
}
export const stateDigest = (state: WorkerState): string => digestOf(live(state));
export const version = (state: WorkerState, digest: string): WorkerState['versions'][number] | null => state.versions.find((v) => v.artifact.digest === digest) ?? null;

/** The expected effect of a step. It is pure, so a plan can say what must be true after each step. */
export function applyStep(state: WorkerState, step: Step): WorkerState {
  const next = structuredClone(state);
  switch (step.action) {
    case 'upload_version':
      next.versions = [{ artifact: step.artifact, bindings: step.bindings, durableObjectTag: step.durableObjectTag }, ...next.versions.filter((v) => v.artifact.digest !== step.artifact.digest)];
      return next;
    case 'deploy_version': {
      const found = version(next, step.artifactDigest);
      if (!found || next.versions.indexOf(found) >= DEPLOYABLE_VERSIONS) throw new AxalError('VERSION_NOT_AVAILABLE', 'this version is not among the deployable ones');
      next.live = [{ artifact: found.artifact, percentage: 100 }];
      return next;
    }
    case 'set_routes': next.routes = [...step.routes]; return next;
    case 'set_queue': if (step.settings === null) delete next.queues[step.queue]; else next.queues[step.queue] = step.settings; return next;
    case 'create_storage': if (!next.storage.includes(step.name)) next.storage.push(step.name); return next;
  }
}

/** Every changed value, in a fixed order. Two equal states give an empty list. */
export function difference(before: Json | undefined, after: Json | undefined, path = ''): Difference[] {
  if (before !== undefined && after !== undefined && digestOf(before) === digestOf(after)) return [];
  const map = (v: Json | undefined): Record<string, Json> | null => (v !== null && typeof v === 'object' ? (Array.isArray(v) ? Object.fromEntries(v.map((x, i) => [String(i), x])) : v) : null);
  const [a, b] = [map(before), map(after)];
  if (!a || !b) return [{ path: path || '/', before: before ?? null, after: after ?? null }];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().flatMap((k) => difference(a[k], b[k], `${path}/${k}`));
}
