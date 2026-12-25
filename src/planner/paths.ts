/** Path grants are literal. A grant with a trailing slash covers its subtree; any other covers one file. */
/** A path with an empty, `.` or `..` part could leave the folder it seems to be in, so no grant covers it. */
const isPlain = (path: string): boolean => path.replace(/\/$/, '').split('/').every((part) => part !== '' && part !== '.' && part !== '..');
export const covers = (grant: string, path: string): boolean => isPlain(path) && (grant.endsWith('/') ? path.startsWith(grant) : grant === path);
export const coveredBy = (grants: readonly string[], path: string): boolean => grants.some((g) => covers(g, path));
export const overlaps = (a: readonly string[], b: readonly string[]): boolean => a.some((x) => b.some((y) => covers(x, y) || covers(y, x)));
