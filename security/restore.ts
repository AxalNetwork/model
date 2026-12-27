import { canonicalize, nowUtc, type Clock, type Database } from '#shared';

/** What is withdrawn by name and stays withdrawn: a stop does not cover it. */
export const NAMED = ['principal', 'key', 'tool', 'connection'] as const;
/** Keep the current list outside the database, because every backup is older. */
export type WithdrawnAuthority = { type: (typeof NAMED)[number]; id: string }[];

/** A database that never held a policy engine has nothing to close. */
export const holdsAuthority = (db: Database): boolean => db.get("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'security_revocations'") !== undefined;

/** Everything that this database knows as withdrawn by name. */
export function withdrawnAuthority(db: Database): WithdrawnAuthority {
  if (!holdsAuthority(db)) return [];
  return NAMED.flatMap((type) => db.all('SELECT DISTINCT target_id FROM security_revocations WHERE target_type = ? ORDER BY target_id', [type]).map((r) => ({ type, id: String(r['target_id']) })));
}

/**
 * Closes the authority in a restored copy. The copy has forgotten what was withdrawn after the snapshot, so every grant and
 * approval in it is ended, as a project stop would do. Principals, keys, tools and connections outlive a stop, so they are withdrawn by name.
 * It only takes authority away, so it needs no signature.
 */
export function closeRestoredAuthority(db: Database, o: { project: string; clock: Clock; withdrawn: WithdrawnAuthority }): void {
  const at = nowUtc(o.clock), body = canonicalize({ reason: 'RESTORED' });
  const known = new Set(withdrawnAuthority(db).map((w) => `${w.type} ${w.id}`));
  const add = (type: string, id: string): void => { db.run('INSERT INTO security_revocations (target_type, target_id, at, body) VALUES (?, ?, ?, ?)', [type, id, at, body]); };
  db.transaction(() => {
    add('project', o.project);
    for (const w of o.withdrawn) if (!known.has(`${w.type} ${w.id}`)) add(w.type, w.id);
  });
}
