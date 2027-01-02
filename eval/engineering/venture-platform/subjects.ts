/** Public, minimized component replicas. Each row has a defect, a plausible incomplete fix and a reference. */
export const families = ['react', 'typescript', 'hono', 'd1', 'worker', 'agent', 'security', 'venture-ux'] as const;
export type Family = typeof families[number];
type Variants = readonly [baseline: string, mutant: string, reference: string];

export const subjects = {
  'react-late-response': ['return rows;', 'return token < current ? previous : rows;', 'return token === current ? rows : previous;'],
  'react-empty-refresh': ['return rows.length ? rows : previous;', 'return failed || !rows.length ? previous : rows;', 'return failed ? previous : rows;'],
  'react-selection-identity': ['return rows[0]?.id ?? null;', 'return rows.find((row) => row.id === id)?.id ?? rows[0]?.id ?? null;', 'return rows.some((row) => row.id === id) ? id : null;'],
  'typescript-zero-value': ['return value || null;', 'return typeof value === "number" ? value : null;', 'return typeof value === "number" && Number.isFinite(value) ? value : null;'],
  'typescript-exhaustive-result': ['return value.ok ? "ready" : "failed";', 'return value.kind === "ready" ? "ready" : "failed";', 'return ({ready: "ready", pending: "waiting", failed: "failed"})[value.kind] ?? "unknown";'],
  'typescript-period-key': ['return period.slice(0, 4);', 'return period.slice(0, 7);', 'return /^\\d{4}-(0[1-9]|1[0-2])$/.test(period) ? period : null;'],
  'hono-public-status': ['return 200;', 'return authenticated ? 200 : 401;', 'return path === "/health" || authenticated ? 200 : 401;'],
  'hono-role-admission': ['return role ? 200 : 401;', 'return role === "advisor" ? 403 : role ? 200 : 401;', 'return role === null ? 401 : role === "operator" ? 200 : 403;'],
  'hono-method-mount': ['return path === "/drafts" ? 200 : 404;', 'return path === "/drafts" && method === "GET" ? 200 : 404;', 'return path !== "/drafts" ? 404 : method === "GET" ? 200 : 405;'],
  'd1-cursor-order': ['return db.prepare("SELECT id FROM items WHERE score > ? ORDER BY score, id").all(score).map((r) => r.id);', 'return db.prepare("SELECT id FROM items WHERE score >= ? AND id > ? ORDER BY score, id").all(score, id).map((r) => r.id);', 'return db.prepare("SELECT id FROM items WHERE score > ? OR (score = ? AND id > ?) ORDER BY score, id").all(score, score, id).map((r) => r.id);'],
  'd1-nullable-column': ['return db.prepare("SELECT amount FROM quotes ORDER BY id").all().map((r) => r.amount || null);', 'return db.prepare("SELECT amount FROM quotes WHERE amount IS NOT NULL ORDER BY id").all().map((r) => r.amount);', 'return db.prepare("SELECT amount FROM quotes ORDER BY id").all().map((r) => r.amount);'],
  'd1-retry-insert': ['db.prepare("INSERT INTO jobs VALUES (?, ?)").run(id, label);', 'db.prepare("INSERT OR REPLACE INTO jobs VALUES (?, ?)").run(id, label);', 'db.prepare("INSERT INTO jobs VALUES (?, ?) ON CONFLICT(id) DO NOTHING").run(id, label);'],
  'worker-retry-status': ['return status >= 400;', 'return status >= 500;', 'return status === 429 || status >= 500 && status <= 599;'],
  'worker-retry-delay': ['return attempt * 1000;', 'return Math.min(8000, attempt * 1000);', 'return Math.min(8000, 1000 * 2 ** (attempt - 1));'],
  'worker-binding-mode': ['return primary || fallback;', 'return mode === "local" ? fallback : primary || fallback;', 'return mode === "local" ? fallback ?? null : primary ?? null;'],
  'agent-duplicate-delivery': ['return events.map((e) => e.id);', 'return [...new Set(events.map((e) => e.id))];', 'return [...new Set(events.filter((e) => e.state === "ready").map((e) => e.id))];'],
  'agent-uncertain-outcome': ['return pending ? "retry" : "done";', 'return pending || unknown ? "hold" : "done";', 'return unknown ? "hold" : pending ? "retry" : "done";'],
  'agent-budget-reservation': ['return spent < limit;', 'return spent + held < limit;', 'return Number.isSafeInteger(cost) && cost >= 0 && spent + held + cost <= limit;'],
  'security-grant-expiry': ['return active;', 'return active && now <= expires;', 'return active && now < expires;'],
  'security-log-fields': ['return Object.keys(record).sort();', 'return Object.keys(record).filter((k) => k !== "token").sort();', 'return ["event", "status"].filter((k) => Object.hasOwn(record, k));'],
  'security-scope-binding': ['return active;', 'return active && grant.company === request.company;', 'return active && grant.company === request.company && grant.purpose === request.purpose;'],
  'venture-ux-runway': ['return months ? String(months) : "Unavailable";', 'return months !== null ? String(months) : "Unavailable";', 'return typeof months === "number" && Number.isFinite(months) ? String(months) : "Unavailable";'],
  'venture-ux-action-label': ['return "Open";', 'return "Open " + name;', 'return visible ? "Open " + name : null;'],
  'venture-ux-deck-state': ['return value ? "ready" : "missing";', 'return error ? "retry" : value ? "ready" : "missing";', 'return error ? "retry" : value === null ? "missing" : "ready";'],
} as const satisfies Record<`${Family}-${string}`, Variants>;

export type CaseId = keyof typeof subjects;
