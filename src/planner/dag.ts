export type Order = { ok: true; order: string[] } | { ok: false; cycle: string[] };

/** Topological order. Ties break by name, so the same graph always gives the same order. */
export function topologicalOrder(edges: ReadonlyMap<string, readonly string[]>): Order {
  const waiting = new Map([...edges].map(([node, deps]) => [node, new Set(deps.filter((d) => edges.has(d)))]));
  const order: string[] = [];
  while (waiting.size) {
    const next = [...waiting].filter(([, deps]) => deps.size === 0).map(([node]) => node).sort()[0];
    if (next === undefined) return { ok: false, cycle: findCycle(waiting) };
    waiting.delete(next);
    for (const deps of waiting.values()) deps.delete(next);
    order.push(next);
  }
  return { ok: true, order };
}

/** Every remaining node has a dependency, so following the first one must repeat a node. */
function findCycle(waiting: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  const path: string[] = [];
  let node = [...waiting.keys()].sort()[0] ?? '';
  while (!path.includes(node)) { path.push(node); node = [...(waiting.get(node) ?? [])].sort()[0] ?? ''; }
  return [...path.slice(path.indexOf(node)), node];
}

/**
 * Everything that is complete before a node can start. A verifier starts while the step it verifies
 * still awaits review, so waiting for a verifier alone does not mean that its step is settled.
 */
export function settledBefore(edges: ReadonlyMap<string, readonly string[]>, verifies: ReadonlyMap<string, string | null>, node: string): Set<string> {
  const settled = new Set<string>();
  const seen = new Set<string>();
  const stack = [node];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) for (const dep of edges.get(next) ?? []) {
    if (verifies.get(next) !== dep) settled.add(dep);
    if (!seen.has(dep)) { seen.add(dep); stack.push(dep); }
  }
  return settled;
}

/** Everything a node depends on, directly or not. */
export function ancestors(edges: ReadonlyMap<string, readonly string[]>, node: string): Set<string> {
  const seen = new Set<string>();
  const stack = [...(edges.get(node) ?? [])];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) if (!seen.has(next)) { seen.add(next); stack.push(...(edges.get(next) ?? [])); }
  return seen;
}
