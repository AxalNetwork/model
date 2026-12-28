/** Who may change a path, read from the table in AGENTS.md. There is no second list to keep right. */
export type Owners = (path: string) => string | null;

export function readOwners(agents: string): Owners {
  const rules: [prefix: string, session: string][] = [];
  for (const row of agents.split('\n')) {
    const [, session, , cell] = /^\| (S\d\d) \| ([^|]*) \| (.*) \|$/.exec(row) ?? [];
    if (!session || !cell) continue;
    // "In `a/`: `b/`, `c/`" means a/b/ and a/c/. What follows "except" belongs to somebody else, whose own row names it.
    const inside = /^In `([^`]+)`:/.exec(cell)?.[1] ?? '';
    const own = cell.slice(inside ? cell.indexOf(':') + 1 : 0).replace(/ except (?:`[^`]+`|[^,]*)/g, '').replace(/their own files in `[^`]+`/, '');
    for (const [, p] of own.matchAll(/`([^`]+\/)`/g)) for (const x of expand(p!)) rules.push([inside + x, session]);
  }
  rules.sort((a, b) => b[0].length - a[0].length);
  return (path) => rules.find(([p]) => path.startsWith(p))?.[1] ?? (path.includes('/') ? null : 'S01');
}
/** `docs/{a,b}/` is two folders. */
const expand = (p: string): string[] => { const m = /^(.*)\{([^}]+)\}(.*)$/.exec(p); return m ? m[2]!.split(',').map((x) => `${m[1]}${x}${m[3]}`) : [p]; };
