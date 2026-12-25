/** Path grants are literal. A grant with a trailing slash covers its subtree; any other covers one file. */
export const covers = (grant: string, path: string): boolean => (grant.endsWith('/') ? path.startsWith(grant) : grant === path);
export const coveredBy = (grants: readonly string[], path: string): boolean => grants.some((g) => covers(g, path));
export const overlaps = (a: readonly string[], b: readonly string[]): boolean => a.some((x) => b.some((y) => covers(x, y) || covers(y, x)));
