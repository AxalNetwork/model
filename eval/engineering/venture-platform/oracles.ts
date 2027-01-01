import type { CaseId } from './subjects.ts';

/**
 * Behavioral specification kept apart from component source. Reproduction discriminates the reported fault.
 * Controls distinguish an incomplete fix from a repair. SQLite probes start from a disposable in-memory schema.
 */
interface Oracle {
  args: string;
  setup?: string;
  reproduce: string;
  controls: string;
  invariant: string;
}
export const oracles: Record<CaseId, Oracle> = {
  'react-late-response': { args: 'token, current, previous, rows', reproduce: 'eq(run(1, 2, ["old"], ["late"]), ["old"]);', controls: 'eq(run(3, 2, ["old"], ["other"]), ["old"]);', invariant: 'eq(run(2, 2, [], ["new"]), ["new"]);' },
  'react-empty-refresh': { args: 'failed, rows, previous', reproduce: 'eq(run(false, [], ["stale"]), []);', controls: 'eq(run(true, ["partial"], ["saved"]), ["saved"]);', invariant: 'eq(run(false, ["new"], ["old"]), ["new"]);' },
  'react-selection-identity': { args: 'rows, id', reproduce: 'eq(run([{id: "a"}, {id: "b"}], "b"), "b");', controls: 'eq(run([{id: "a"}], "removed"), null);', invariant: 'eq(run([], "a"), null);' },
  'typescript-zero-value': { args: 'value', reproduce: 'eq(run(0), 0);', controls: 'eq(run(NaN), null); eq(run(Infinity), null);', invariant: 'eq(run(null), null);' },
  'typescript-exhaustive-result': { args: 'value', reproduce: 'eq(run({kind: "pending"}), "waiting");', controls: 'eq(run({kind: "external"}), "unknown");', invariant: 'eq(run({kind: "failed"}), "failed");' },
  'typescript-period-key': { args: 'period', reproduce: 'eq(run("2026-03"), "2026-03");', controls: 'eq(run("2026-99"), null); eq(run("2026-04-04"), null);', invariant: 'eq(run("2026-12").slice(0, 4), "2026");' },
  'hono-public-status': { args: 'path, authenticated', reproduce: 'eq(run("/deals", false), 401);', controls: 'eq(run("/health", false), 200);', invariant: 'eq(run("/deals", true), 200);' },
  'hono-role-admission': { args: 'role', reproduce: 'eq(run("advisor"), 403);', controls: 'eq(run("entrepreneur"), 403);', invariant: 'eq([run(null), run("operator")], [401, 200]);' },
  'hono-method-mount': { args: 'path, method', reproduce: 'eq(run("/drafts", "POST"), 405);', controls: 'eq(run("/drafts", "DELETE"), 405);', invariant: 'eq([run("/drafts", "GET"), run("/absent", "GET")], [200, 404]);' },
  'd1-cursor-order': { args: 'db, score, id', setup: 'const db = new DatabaseSync(":memory:"); db.exec("CREATE TABLE items (id TEXT, score INTEGER); INSERT INTO items VALUES (\'a\',1),(\'c\',1),(\'b\',2)"); t.after(() => db.close());', reproduce: 'eq(run(db, 1, "a"), ["c", "b"]);', controls: 'eq(run(db, 1, "c"), ["b"]);', invariant: 'eq(run(db, 2, "b"), []);' },
  'd1-nullable-column': { args: 'db', setup: 'const db = new DatabaseSync(":memory:"); db.exec("CREATE TABLE quotes (id INTEGER, amount INTEGER); INSERT INTO quotes VALUES (1, 0), (2, NULL), (3, 125)"); t.after(() => db.close());', reproduce: 'eq(run(db), [0, null, 125]);', controls: 'eq(run(db).length, 3);', invariant: 'eq(run(db).at(-1), 125);' },
  'd1-retry-insert': { args: 'db, id, label', setup: 'const db = new DatabaseSync(":memory:"); db.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, label TEXT)"); t.after(() => db.close());', reproduce: 'run(db, "a", "initial"); doesNotThrow(() => run(db, "a", "replayed")); eq(db.prepare("SELECT label FROM jobs").all().map((r) => r.label), ["initial"]);', controls: 'run(db, "a", "original"); run(db, "b", "second"); eq(db.prepare("SELECT count(*) AS n FROM jobs").get().n, 2);', invariant: 'run(db, "a", "initial"); eq(db.prepare("SELECT label FROM jobs").get().label, "initial");' },
  'worker-retry-status': { args: 'status', reproduce: 'eq(run(403), false);', controls: 'eq(run(429), true); eq(run(600), false);', invariant: 'eq(run(503), true);' },
  'worker-retry-delay': { args: 'attempt', reproduce: 'eq(run(4), 8000);', controls: 'eq(run(9), 8000);', invariant: 'eq(run(2), 2000);' },
  'worker-binding-mode': { args: 'mode, primary, fallback', reproduce: 'eq(run("local", "prod", "fixture"), "fixture");', controls: 'eq(run("production", null, "fixture"), null);', invariant: 'eq(run("production", "worker", "fixture"), "worker");' },
  'agent-duplicate-delivery': { args: 'events', reproduce: 'eq(run([{id:"a",state:"ready"},{id:"a",state:"ready"}]), ["a"]);', controls: 'eq(run([{id:"b",state:"held"}]), []);', invariant: 'eq(run([{id:"c",state:"ready"}]), ["c"]);' },
  'agent-uncertain-outcome': { args: 'pending, unknown', reproduce: 'eq(run(true, true), "hold");', controls: 'eq(run(true, false), "retry");', invariant: 'eq(run(false, false), "done");' },
  'agent-budget-reservation': { args: 'spent, held, cost, limit', reproduce: 'eq(run(50, 20, 35, 100), false);', controls: 'eq(run(50, 20, NaN, 100), false);', invariant: 'eq(run(50, 20, 30, 100), true);' },
  'security-grant-expiry': { args: 'active, now, expires', reproduce: 'eq(run(true, 10, 10), false);', controls: 'eq(run(true, 9, 10), true);', invariant: 'eq(run(false, 9, 10), false);' },
  'security-log-fields': { args: 'record', reproduce: 'eq(run({event:"r", token:"fixture"}), ["event"]);', controls: 'eq(run({event:"r", notes:"private sample"}), ["event"]);', invariant: 'eq(run({event:"r", status:"done"}), ["event", "status"]);' },
  'security-scope-binding': { args: 'active, grant, request', reproduce: 'eq(run(true,{company:"a",purpose:"read"},{company:"b",purpose:"read"}),false);', controls: 'eq(run(true,{company:"a",purpose:"read"},{company:"a",purpose:"export"}),false);', invariant: 'eq(run(true,{company:"a",purpose:"read"},{company:"a",purpose:"read"}),true);' },
  'venture-ux-runway': { args: 'months', reproduce: 'eq(run(0), "0");', controls: 'eq(run(NaN), "Unavailable");', invariant: 'eq(run(null), "Unavailable");' },
  'venture-ux-action-label': { args: 'visible, name', reproduce: 'eq(run(true, "Demo deck"), "Open Demo deck");', controls: 'eq(run(false, "Demo deck"), null);', invariant: 'eq(run(true, "Financial plan").startsWith("Open"), true);' },
  'venture-ux-deck-state': { args: 'error, value', reproduce: 'eq(run(true, null), "retry");', controls: 'eq(run(false, 0), "ready");', invariant: 'eq(run(false, null), "missing");' },
};
