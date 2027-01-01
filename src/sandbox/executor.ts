import { chmodSync, chownSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  AxalError, canonicalize, deriveId, digestOf, linkTo, nowUtc, RecordStore, scanText, seal, sha256, toUtc,
  type Clock, type Database, type Migration, type OperationReceipt, testRunProblem, type TestRef, type TestRun,
} from '#shared';
import { attest, covers, type Attestation, type Denial, type PolicyEngine, type Signer, type SignedRequest } from '../../security/index.ts';
import { commandLine, GUEST_ENV, limitsOf, refuse, sandboxRequestId, treeDigestOf, type Limits, type ManifestEntry, type Patch, type PatchManifest, type SandboxRefusal, type Snapshot } from './contract.ts';
import { runGuest, type GuestEnd } from './guest.ts';
import { checkInventory, inventoryDigest, JUDGE_COMMAND, JUDGE_DRIVER_DIGEST, judgeAnswers, judgeLine, judgmentProblem, modulesOf, type JudgeInventory, type Judgment } from './judge.ts';
import { allGone, claimHostUser, type Isolation } from './isolation.ts';
import type { DependencyCache } from './store.ts';
import { ToolchainStore } from './store.ts';
import { readTests } from './tests.ts';
import { checkSnapshot, isWorkspacePath, manifestOf, readTree, removeFrom, writeInto } from './tree.ts';

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'workspaces', sql: `
  CREATE TABLE sandbox_workspaces (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, principal_id TEXT NOT NULL, source_sha TEXT NOT NULL, fence INTEGER NOT NULL, spec TEXT NOT NULL,
    base TEXT NOT NULL, tree TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('ready', 'running', 'closing', 'closed')),
    host_id INTEGER, owner TEXT NOT NULL, authority TEXT NOT NULL, expires_at TEXT NOT NULL, closed_because TEXT
  ) STRICT;
  CREATE UNIQUE INDEX sandbox_one_workspace_per_task ON sandbox_workspaces (task_id) WHERE state <> 'closed';
  CREATE TABLE sandbox_fences (task_id TEXT PRIMARY KEY, highest INTEGER NOT NULL) STRICT;
` }];

export type WorkspaceSpec = { writePaths: string[]; ttlMs: number; dependencies: string | null };
export type CreateIntent = { treeDigest: string; spec: WorkspaceSpec };
export type WriteIntent = { workspaceId: string; path: string; contentDigest: string | null; executable: boolean; baseDigest: string | null };
/** `expected` names the tests that must report a pass. Without it a run can succeed, but it is no evidence for a handoff. */
export type RunIntent = { workspaceId: string; commandId: string; files: string[]; limits: Partial<Limits>; expected?: TestRef[]; /** Digest of the inventory for `node.judge`. The caller never sees the inventory itself. */ inventory?: string };

/** Everything that decided the outcome of a run. Its digest is the receipt's `inputDigest`. */
export type RunEvidence = {
  sourceSha: string; baseTreeDigest: string; patchDigest: string; treeDigest: string; commandId: string; files: string[]; expected: TestRef[]; limits: Limits; dependencies: string | null; toolchainDigest: string;
  isolation: { kernel: string; launcherDigest: string; checkedAt: string };
  /** Only for `node.judge`: which cases, and the program that asked them. */
  judge?: { inventory: string; driverDigest: string };
};
/** Text from the guest. It is data: whatever it claims, the exit code and the receipt come from outside. */
export type GuestOutput = { trust: 'untrusted'; stdout: string; stderr: string; digest: string; truncated: boolean; withheldLines: number };
/**
 * `tests` is what the test runner in the guest reported, or null if the report is missing, repeated or incomplete.
 * `judged` is there only for `node.judge`. The host made it, and the text of such a run is withheld because it can hold the questions.
 */
export type RunOutput = GuestOutput & { tests: TestRun | null; judged?: Judgment | null };
export type RunResult = { evidence: RunEvidence; output: RunOutput; exitCode: number | null; signal: number | null; peakMemoryBytes: number | null };
export type Signed = { receipt: OperationReceipt; attestation: Attestation };
export type Failure = { ok: false; code: SandboxRefusal | Denial; message: string; signed: Signed | null; run: RunResult | null };
export type CreateAnswer = { ok: true; workspaceId: string; expiresAt: string; signed: Signed } | Failure;
export type WriteAnswer = { ok: true; signed: Signed; treeDigest: string } | Failure;
export type RunAnswer = { ok: true; signed: Signed; run: RunResult } | Failure;
export type ExecutorOptions = {
  db: Database; clock: Clock; engine: PolicyEngine; root: string; dependencies: DependencyCache;
  /** Signs the receipts. It lives outside the guest, so no program in the guest can make one. */
  signer: Signer;
  /** Null keeps execution off. Workspaces and patches still work, because they run no code. */
  isolation: Isolation | null;
  /** The cases of the outside judge, by digest. The host keeps them away from everybody who writes changes. */
  inventories?: (digest: string) => JudgeInventory | null;
  python?: string; recheckEveryMs?: number;
};

type Row = { id: string; taskId: string; principalId: string; sourceSha: string; fence: number; spec: WorkspaceSpec; base: ManifestEntry[]; tree: ManifestEntry[]; state: string; hostId: number | null; owner: string; authority: string; expiresAt: string };
type Allowed = Extract<ReturnType<PolicyEngine['authorize']>, { allowed: true }>;
const MAX_TTL_MS = 3_600_000;
const FREE = { currency: 'USD', state: 'not_applicable' as const, reservedMicros: 0, billedMicros: null };

/** Identity of a process that survives neither a restart nor the reuse of its number. */
export const processIdentity = (pid = process.pid): string => {
  try { return `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${pid}:${readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ')[19] ?? ''}`; } catch { return `unknown:${pid}`; }
};

/** Makes guest text safe to print and store: no terminal control, and no line that looks like a secret. */
export function cleanOutput(stdout: Buffer, stderr: Buffer, truncated: boolean): GuestOutput {
  let withheldLines = 0;
  const clean = (raw: Buffer): string => raw.toString('utf8').replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '\ufffd').split('\n').map((line) => {
    if (!scanText(line).length) return line;
    withheldLines += 1;
    return '[line withheld: it looks like a secret]';
  }).join('\n');
  const text = { stdout: clean(stdout), stderr: clean(stderr) };
  return { trust: 'untrusted', ...text, digest: digestOf(text), truncated, withheldLines };
}

/**
 * Runs approved commands on a private copy of one snapshot. One workspace per task, one writer, and
 * a guest that holds nothing worth stealing. Authority is checked at every step and again during a
 * run. The result of a job is a patch and a signed receipt; nothing here can reach GitHub.
 */
export class SandboxExecutor {
  readonly #o: ExecutorOptions;
  readonly #db: Database;
  readonly #jobs: string;
  readonly #owner = processIdentity();
  readonly #toolchains: ToolchainStore;
  readonly #running = new Map<string, { stop(code: SandboxRefusal | Denial): void; ended: Promise<void> }>();
  readonly records: RecordStore;

  constructor(options: ExecutorOptions) {
    this.#o = options;
    this.#db = options.db;
    this.#db.migrate('sandbox_executor', MIGRATIONS);
    this.records = new RecordStore(options.db, options.engine.project);
    this.#jobs = join(options.root, 'jobs');
    mkdirSync(this.#jobs, { recursive: true });
    chmodSync(this.#jobs, 0o711);
    this.#toolchains = new ToolchainStore(options.root);
  }
  /** Whether code can run now, and if not, why. */
  get execution(): { enabled: boolean; reason: string | null } { return this.#o.isolation?.isCurrent(this.#o.clock) ? { enabled: true, reason: null } : { enabled: false, reason: 'ISOLATION_UNVERIFIED' }; }

  async create(call: { signed: SignedRequest; spec: WorkspaceSpec; snapshot: Snapshot }): Promise<CreateAnswer> {
    // Private copies, because the caller keeps its own while this waits.
    const { signed, spec } = structuredClone({ signed: call.signed, spec: call.spec });
    const snapshot: Snapshot = { treeDigest: call.snapshot.treeDigest, files: call.snapshot.files.map((f) => ({ ...f, content: Buffer.from(f.content) })) };
    const startedAt = nowUtc(this.#o.clock);
    let use: Allowed | null = null;
    const input = digestOf({ treeDigest: snapshot.treeDigest, spec });
    try {
      const { writePaths, ttlMs, dependencies } = spec;
      if (Object.keys(spec).length !== 3 || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS || writePaths.length > 200 || writePaths.some((p) => !isWorkspacePath(p.replace(/\/$/, '')))) refuse('SPEC_INVALID', 'the workspace specification is not valid');
      this.#bound(signed, 'create', { treeDigest: snapshot.treeDigest, spec } satisfies CreateIntent, 'sandbox.create', 'snapshot', signed.request.sourceSha);
      const manifest = checkSnapshot(snapshot, limitsOf());
      if (dependencies !== null) this.#o.dependencies.resolve(dependencies);
      use = this.#authorize(signed);
      const { taskId, principalId, sourceSha } = use.request;
      const fence = use.request.fence ?? refuse('FENCE_STALE', 'a lease is needed');
      await this.#supersede(taskId, fence);
      const id = deriveId('ws', use.request.id);
      const expiresAt = toUtc(this.#o.clock.nowMs() + ttlMs);
      // The row comes first. If this process dies in the next line, recovery still finds the folder.
      const authority = use.receipt.entry.digest;
      const mine = this.#db.transaction(() => {
        this.#requireAuthority(authority);
        const highest = this.#db.get('SELECT highest FROM sandbox_fences WHERE task_id = ?', [taskId]);
        if (highest?.['highest'] !== fence) refuse('FENCE_STALE', 'a newer lease exists');
        return this.#db.run("INSERT INTO sandbox_workspaces VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', NULL, ?, ?, ?, NULL) ON CONFLICT DO NOTHING", [id, taskId, principalId, sourceSha, fence, canonicalize(spec), canonicalize(manifest), canonicalize(manifest), this.#owner, authority, expiresAt]);
      });
      if (mine.changes !== 1) refuse('WORKSPACE_BUSY', 'another process opened a workspace for this task');
      try {
        const job = join(this.#jobs, id);
        mkdirSync(job, { mode: 0o700 });
        for (const name of ['tree', 'mnt']) { mkdirSync(join(job, name)); chmodSync(join(job, name), 0o755); }
        for (const file of snapshot.files) writeInto(join(job, 'tree'), file);
        if (dependencies !== null) { mkdirSync(join(job, 'tree', 'node_modules')); chmodSync(join(job, 'tree', 'node_modules'), 0o755); }
        if (treeDigestOf(manifestOf(readTree(join(job, 'tree')))) !== snapshot.treeDigest) refuse('SNAPSHOT_CHANGED', 'the written files do not match the snapshot');
      } catch (error) { await this.destroy(id, 'SETUP_FAILED'); throw error; }
      return { ok: true, workspaceId: id, expiresAt, signed: this.#receipt(signed, use, 'sandbox.create', startedAt, input, { output: digestOf({ id, treeDigest: snapshot.treeDigest }), effect: 'confirmed' }) };
    } catch (error) { return this.#failed(signed, use, 'sandbox.create', startedAt, input, error); }
  }

  /** Changes one file. `content` null deletes it. The base digest must match, so no change is lost without notice. */
  async write(call: { signed: SignedRequest; workspaceId: string; path: string; content: Buffer | null; executable?: boolean; baseDigest: string | null }): Promise<WriteAnswer> {
    const { workspaceId, path, executable = false, baseDigest } = call;
    const signed = structuredClone(call.signed), content = call.content === null ? null : Buffer.from(call.content); // the caller keeps its own while this waits
    const startedAt = nowUtc(this.#o.clock);
    let use: Allowed | null = null;
    const intent: WriteIntent = { workspaceId, path, contentDigest: content === null ? null : sha256(content), executable, baseDigest };
    const input = digestOf(intent);
    try {
      if (!isWorkspacePath(path)) refuse('PATH_NOT_GRANTED', 'this path can never be written');
      this.#bound(signed, 'write', intent, 'patch.write', 'path', path);
      use = this.#authorize(signed);
      await this.#checkWorkspace(workspaceId, use);
      const authority = use;
      const treeDigest = this.#db.transaction(() => {
        const row = this.#workspaceFor(workspaceId, authority);
        if (!row.spec.writePaths.some((p) => covers({ type: 'path', id: p }, { type: 'path', id: path }))) refuse('PATH_NOT_GRANTED', 'the path is outside the write scope of this workspace');
        if (row.state !== 'ready') refuse('WORKSPACE_BUSY', 'a command is running on this tree');
        this.#requireActive(row, authority);
        const tree = join(this.#jobs, row.id, 'tree'), now = this.#treeOf(row);
        const before = row.tree.find((e) => e.path === path) ?? null;
        if ((before?.digest ?? null) !== baseDigest || (content === null && !before)) refuse('WRITE_CONFLICT', 'the file is not the version this change is based on');
        const next = content === null ? null : { path, content, executable };
        if (next) {
          const files = [...now.filter((f) => f.path !== path), next];
          checkSnapshot({ files, treeDigest: treeDigestOf(manifestOf(files)) }, limitsOf());
        }
        this.#requireActive(row, authority);
        if (next) writeInto(tree, next); else removeFrom(tree, path);
        const manifest = [...row.tree.filter((e) => e.path !== path), ...(intent.contentDigest === null ? [] : [{ path, digest: intent.contentDigest, executable }])].sort((a, b) => (a.path < b.path ? -1 : 1));
        this.#db.run('UPDATE sandbox_workspaces SET tree = ? WHERE id = ?', [canonicalize(manifest), row.id]);
        return treeDigestOf(manifest);
      });
      return { ok: true, treeDigest, signed: this.#receipt(signed, use, 'patch.write', startedAt, input, { output: treeDigest, effect: 'confirmed' }) };
    } catch (error) { return this.#failed(signed, use, 'patch.write', startedAt, input, error); }
  }

  async run(call: { signed: SignedRequest } & RunIntent, signal?: AbortSignal): Promise<RunAnswer> {
    const { workspaceId, commandId } = call, signed = structuredClone(call.signed);
    // Copies, because the caller keeps its own while this waits.
    const { files, limits: asked, expected, inventory } = structuredClone({ files: call.files, limits: call.limits, expected: call.expected, inventory: call.inventory });
    const intent: RunIntent = { workspaceId, commandId, files, limits: asked, ...(expected ? { expected } : {}), ...(inventory === undefined ? {} : { inventory }) };
    const startedAt = nowUtc(this.#o.clock);
    let use: Allowed | null = null;
    let result: RunResult | null = null;
    let input = digestOf(intent);
    try {
      const isolation = this.#o.isolation;
      if (!isolation?.isCurrent(this.#o.clock)) return refuse('ISOLATION_UNVERIFIED', 'no current proof of isolation, so nothing runs');
      const nonce = digestOf(['judge', signed.request.id]).slice(7, 39);
      const judge = commandId === JUDGE_COMMAND ? this.#inventory(inventory, files) : null;
      if (!judge && inventory !== undefined) refuse('ARGUMENTS_INVALID', 'only the judge takes an inventory');
      const argv = judge ? judgeLine(judge, nonce) : commandLine(commandId, files);
      const limits = limitsOf(asked);
      if (expected && (commandId !== 'node.test' || !expected.length || expected.length > 500 || expected.some((e) => !files.includes(e.file)))) refuse('ARGUMENTS_INVALID', 'only tests in the requested files can be expected');
      this.#bound(signed, 'run', intent, 'sandbox.exec', 'command', commandId);
      use = this.#authorize(signed);
      await this.#checkWorkspace(workspaceId, use);
      const row = this.#workspaceFor(workspaceId, use);
      this.#requireActive(row, use);
      this.#treeOf(row);
      // A judged module may be missing before the change that adds it. Its cases are then wrong.
      if (!judge && files.some((f) => !row.tree.some((e) => e.path === f))) refuse('ARGUMENTS_INVALID', 'the workspace does not contain this file');
      const dependencies = row.spec.dependencies === null ? null : this.#o.dependencies.resolve(row.spec.dependencies);
      this.#toolchains.verify(isolation.toolchain);
      const { kernel, launcherDigest, checkedAt } = isolation.report;
      const evidence: RunEvidence = {
        sourceSha: row.sourceSha, baseTreeDigest: treeDigestOf(row.base), patchDigest: digestOf(this.#manifest(row)), treeDigest: treeDigestOf(row.tree), commandId, files, expected: expected ?? [], limits, dependencies: row.spec.dependencies, toolchainDigest: isolation.toolchain.digest,
        isolation: { kernel, launcherDigest, checkedAt }, ...(judge ? { judge: { inventory: inventoryDigest(judge), driverDigest: JUDGE_DRIVER_DIGEST } } : {}),
      };
      input = digestOf(evidence);
      const { end, stopped, usage } = await this.#guest(row, use, isolation, argv, limits, dependencies, signal);
      if (stopped) throw new AxalError(stopped, 'the command did not finish with usable authority');
      this.#requireActive(this.#workspaceFor(workspaceId, use), use);
      const { tests, stderr } = commandId === 'node.test' ? readTests(end.stderr, files) : { tests: null, stderr: end.stderr };
      const judged = judge && end.exitCode === 0 ? judgeAnswers(end.stdout, judge, nonce) : null;
      const none = Buffer.alloc(0);
      result = { evidence, output: judge ? { ...cleanOutput(none, none, end.outputExceeded), tests, judged } : { ...cleanOutput(end.stdout, stderr, end.outputExceeded), tests }, exitCode: end.exitCode, signal: end.signal, peakMemoryBytes: usage.peakMemoryBytes };
      const code = this.#problem(end, usage.outOfMemory);
      if (code) throw new AxalError(code, code === 'COMMAND_FAILED' ? 'the command ended with an error' : 'the command did not finish');
      const problem = expected ? testRunProblem(expected, tests) : null;
      if (problem) refuse('TESTS_NOT_PROVEN', `the expected tests did not all report a pass: ${problem}`);
      const wrong = judge ? judgmentProblem(judged, { inventory: inventoryDigest(judge), cases: judge.cases.map((c) => c.id) }) : null;
      if (wrong) refuse(wrong === 'NOT_PASSED' ? 'ANSWERS_WRONG' : 'ANSWERS_MISSING', wrong === 'NOT_PASSED' ? 'at least one answer is wrong' : 'the program did not answer each question once');
      this.#treeOf(row);
      return { ok: true, run: result, signed: this.#receipt(signed, use, 'sandbox.exec', startedAt, input, { output: digestOf(result.output), effect: 'none', exitCode: 0 }) };
    } catch (error) { return this.#failed(signed, use, 'sandbox.exec', startedAt, input, error, result); }
  }

  /** What this workspace changed. The digest identifies the change for the review, the tests and the approval. */
  patch(workspaceId: string): Patch {
    const row = this.#row(workspaceId) ?? refuse('WORKSPACE_UNKNOWN', 'there is no such workspace');
    if (row.state !== 'ready') refuse(row.state === 'running' ? 'WORKSPACE_BUSY' : 'WORKSPACE_CLOSED', 'the workspace is not open');
    this.#requireActive(row);
    const files = new Map(this.#treeOf(row).map((f) => [f.path, f.content]));
    const manifest = this.#manifest(row);
    return { manifest, digest: digestOf(manifest), contents: new Map(manifest.files.filter((f) => f.after !== null).map((f) => [f.path, files.get(f.path) ?? refuse('TREE_TAMPERED', 'a changed file is missing')])) };
  }

  /** Ends a run if there is one and removes every trace. Safe to repeat. Stopping never needs permission. */
  async destroy(workspaceId: string, because: SandboxRefusal | Denial | 'DONE' = 'DONE'): Promise<{ closed: boolean }> {
    const row = this.#row(workspaceId);
    if (!row || row.state === 'closed') return { closed: true };
    // The tombstone is written before anything is removed, so an interrupted cleanup is continued and never forgotten.
    this.#db.run("UPDATE sandbox_workspaces SET state = 'closing', closed_because = coalesce(closed_because, ?) WHERE id = ? AND state <> 'closed'", [because, row.id]);
    const running = this.#running.get(row.id);
    if (running) { running.stop('CANCELLED'); await running.ended; }
    const { groups } = this.#o.isolation ?? { groups: null };
    const hostId = Number(this.#db.get('SELECT host_id FROM sandbox_workspaces WHERE id = ?', [row.id])?.['host_id'] ?? 0);
    // The group reserves the user. It goes last, so a user with a process left is never given to another job.
    const user = `user-${hostId}`;
    if (hostId > 0 && !(groups && await groups.empty(user) && (process.getuid?.() !== 0 || await allGone(hostId)) && await groups.destroy(user))) return this.#stuck(row.id);
    try { rmSync(join(this.#jobs, row.id), { recursive: true, force: true }); } catch { return this.#stuck(row.id); }
    if (existsSync(join(this.#jobs, row.id))) return this.#stuck(row.id);
    this.#db.run("UPDATE sandbox_workspaces SET state = 'closed', host_id = NULL WHERE id = ? AND state = 'closing'", [row.id]);
    this.#o.engine.audit.append('sandbox', { verdict: 'closed', code: because, workspaceId: row.id });
    return { closed: true };
  }

  /** Closes what expired, what lost its owner, and folders that no row explains. Call it at start and at intervals. */
  async recover(): Promise<{ closed: string[]; stuck: string[]; strayFolders: number }> {
    const result = { closed: [] as string[], stuck: [] as string[], strayFolders: 0 };
    const now = nowUtc(this.#o.clock);
    for (const r of this.#db.all("SELECT id FROM sandbox_workspaces WHERE state <> 'closed'")) {
      const row = this.#row(String(r['id']));
      if (!row) continue;
      const orphaned = processIdentity(Number(row.owner.split(':')[1])) !== row.owner;
      if (!orphaned && now < row.expiresAt && row.state !== 'closing') continue;
      if (row.owner !== this.#owner && !orphaned) continue; // its own process is alive and cleans up after itself
      const { closed } = await this.destroy(row.id, orphaned ? 'WORKER_CRASHED' : 'WORKSPACE_EXPIRED');
      (closed ? result.closed : result.stuck).push(row.id);
    }
    for (const name of readdirSync(this.#jobs)) {
      const row = this.#row(name);
      if (row && row.state !== 'closed') continue;
      rmSync(join(this.#jobs, name), { recursive: true, force: true });
      result.strayFolders += 1;
    }
    return result;
  }
  /** Workspaces that still exist in any form. */
  open(): string[] { return this.#db.all("SELECT id FROM sandbox_workspaces WHERE state <> 'closed' ORDER BY id").map((r) => String(r['id'])); }

  #stuck(id: string): { closed: false } { this.#o.engine.audit.append('sandbox', { verdict: 'stuck', code: 'CLEANUP_FAILED', workspaceId: id }); return { closed: false }; }

  #row(id: string): Row | null {
    const r = this.#db.get('SELECT * FROM sandbox_workspaces WHERE id = ?', [id]);
    return r ? {
      id, taskId: String(r['task_id']), principalId: String(r['principal_id']), sourceSha: String(r['source_sha']), fence: Number(r['fence']), spec: JSON.parse(String(r['spec'])) as WorkspaceSpec, base: JSON.parse(String(r['base'])) as ManifestEntry[], tree: JSON.parse(String(r['tree'])) as ManifestEntry[],
      state: String(r['state']), hostId: r['host_id'] === null ? null : Number(r['host_id']), owner: String(r['owner']), authority: String(r['authority']), expiresAt: String(r['expires_at']),
    } : null;
  }

  /** The signed request must name this operation, this resource and, through its id, this exact intent. */
  #bound(signed: SignedRequest, operation: 'create' | 'write' | 'run', intent: unknown, capability: string, type: string, resource: string): void {
    const q = signed.request;
    if (q.capability !== capability || q.resource.type !== type || q.resource.id !== resource || q.id !== sandboxRequestId(operation, intent, q.issuedAt)) refuse('REQUEST_MISMATCH', 'the signed request is for something else');
  }
  /** The inventory with exactly this digest. The caller names the modules as well, so that its signature covers them. */
  #inventory(digest: string | undefined, files: readonly string[]): JudgeInventory {
    const found = digest === undefined ? null : this.#o.inventories?.(digest) ?? null;
    if (!found || inventoryDigest(checkInventory(found)) !== digest) return refuse('ARGUMENTS_INVALID', 'this host has no such inventory');
    return canonicalize(modulesOf(found)) === canonicalize(files) ? found : refuse('ARGUMENTS_INVALID', 'the files are not the modules of the inventory');
  }
  #authorize(signed: SignedRequest): Allowed {
    const verdict = this.#o.engine.authorize(signed);
    if (!verdict.allowed) throw new AxalError(verdict.code, 'the policy denied this operation');
    return verdict;
  }

  /** A newer lease closes the older workspace first. An equal one must close its own workspace itself. */
  async #supersede(taskId: string, fence: number): Promise<void> {
    const highest = Number(this.#db.get('SELECT highest FROM sandbox_fences WHERE task_id = ?', [taskId])?.['highest'] ?? 0);
    if (fence < highest) refuse('FENCE_STALE', 'a newer lease exists');
    this.#db.run('INSERT INTO sandbox_fences VALUES (?, ?) ON CONFLICT (task_id) DO UPDATE SET highest = max(highest, excluded.highest)', [taskId, fence]);
    const open = this.#db.get("SELECT id, fence FROM sandbox_workspaces WHERE task_id = ? AND state <> 'closed'", [taskId]);
    if (!open) return;
    if (Number(open['fence']) >= fence) refuse('WORKSPACE_BUSY', 'this task has an open workspace');
    if (!(await this.destroy(String(open['id']), 'FENCE_STALE')).closed) refuse('CLEANUP_FAILED', 'the older workspace could not be removed');
  }

  #workspaceFor(id: string, use: Allowed): Row {
    const row = this.#row(id);
    const q = use.request;
    // One answer for a missing workspace and for somebody else's, so nobody learns which exist.
    if (!row || row.taskId !== q.taskId || row.principalId !== q.principalId || row.sourceSha !== q.sourceSha) return refuse('WORKSPACE_UNKNOWN', 'there is no such workspace for this task and principal');
    if (row.state === 'closing' || row.state === 'closed') refuse('WORKSPACE_CLOSED', 'the workspace is closed');
    const highest = Number(this.#db.get('SELECT highest FROM sandbox_fences WHERE task_id = ?', [row.taskId])?.['highest'] ?? 0);
    if (q.fence !== row.fence || row.fence !== highest) refuse('FENCE_STALE', 'the workspace belongs to another lease');
    return row;
  }

  #workspaceDenial(row: Row): Denial | 'WORKSPACE_EXPIRED' | null {
    return nowUtc(this.#o.clock) >= row.expiresAt ? 'WORKSPACE_EXPIRED' : this.#o.engine.recheck(row.authority);
  }

  #requireAuthority(digest: string): void {
    const denial = this.#o.engine.recheck(digest);
    if (denial) throw new AxalError(denial, 'the authority for this operation ended');
  }

  #requireActive(row: Row, use?: Allowed): void {
    const denial = this.#workspaceDenial(row);
    if (denial) throw new AxalError(denial, 'the authority for this workspace ended');
    if (use) this.#requireAuthority(use.receipt.entry.digest);
  }

  async #checkWorkspace(id: string, use: Allowed): Promise<void> {
    const row = this.#workspaceFor(id, use);
    const denial = this.#workspaceDenial(row);
    if (denial) { await this.destroy(row.id, denial); throw new AxalError(denial, 'the authority for this workspace ended'); }
  }
  /** Reads the files and compares them with the record. A difference means that something else wrote there. */
  #treeOf(row: Row): ReturnType<typeof readTree> {
    const files = readTree(join(this.#jobs, row.id, 'tree'));
    if (treeDigestOf(manifestOf(files)) !== treeDigestOf(row.tree)) refuse('TREE_TAMPERED', 'the files changed outside the sandbox');
    return files;
  }
  #manifest(row: Row): PatchManifest {
    const base = new Map(row.base.map((e) => [e.path, e]));
    const tree = new Map(row.tree.map((e) => [e.path, e]));
    const files = [...new Set([...base.keys(), ...tree.keys()])].sort().flatMap((path) => {
      const [before, after] = [base.get(path), tree.get(path)];
      return before?.digest === after?.digest && before?.executable === after?.executable ? [] : [{ path, before: before?.digest ?? null, after: after?.digest ?? null, executable: after?.executable ?? false }];
    });
    return { schemaVersion: '1.0.0', kind: 'PatchManifest', sourceSha: row.sourceSha, baseTreeDigest: treeDigestOf(row.base), files };
  }

  async #guest(row: Row, use: Allowed, isolation: Isolation, argv: string[], limits: Limits, dependencies: string | null, signal: AbortSignal | undefined): Promise<{ end: GuestEnd; stopped: SandboxRefusal | Denial | null; usage: ReturnType<Isolation['groups']['usage']> }> {
    if (signal?.aborted) refuse('CANCELLED', 'the run was cancelled');
    this.#db.transaction(() => {
      const current = this.#workspaceFor(row.id, use);
      if (treeDigestOf(current.tree) !== treeDigestOf(row.tree)) refuse('TREE_TAMPERED', 'the workspace changed while checking the command');
      if (!isolation.isCurrent(this.#o.clock)) refuse('ISOLATION_UNVERIFIED', 'the proof expired while checking the command');
      this.#requireActive(current, use);
      if (this.#db.run("UPDATE sandbox_workspaces SET state = 'running' WHERE id = ? AND state = 'ready'", [row.id]).changes !== 1) refuse('WORKSPACE_BUSY', 'another command is running in this workspace');
    });
    const { groups } = isolation;
    const job = join(this.#jobs, row.id);
    const own = (id: number): void => { if (process.getuid?.() === 0) for (const path of [job, join(job, 'mnt')]) chownSync(path, id, id); };
    let stopped: SandboxRefusal | Denial | null = null;
    let finish: () => void = () => {};
    const ended = new Promise<void>((resolve) => { finish = resolve; });
    let claimed: ReturnType<typeof claimHostUser> | null = null;
    const kill = (): void => { if (claimed) for (const pid of groups.processes(claimed.group)) { try { process.kill(pid, 'SIGKILL'); } catch { /* it ended by itself */ } } };
    const stop = (code: SandboxRefusal | Denial): void => { stopped ??= code; kill(); };
    const onCancel = (): void => stop('CANCELLED');
    this.#running.set(row.id, { stop, ended });
    const watch = setInterval(() => {
      if (stopped) return kill(); // again, in case the guest was still starting the first time
      const denial = this.#o.engine.recheck(use.receipt.entry.digest) ?? this.#o.engine.recheck(row.authority);
      if (denial) stop(denial); else if (nowUtc(this.#o.clock) >= row.expiresAt) stop('WORKSPACE_EXPIRED');
    }, this.#o.recheckEveryMs ?? 100);
    // The launcher enforces the same deadline. This one covers a launcher that hangs.
    const deadline = setTimeout(() => stop('TIMEOUT'), limits.wallMs + 5000);
    signal?.addEventListener('abort', onCancel, { once: true });
    let clean = false, launched = false;
    try {
      claimed = claimHostUser(groups, limits);
      if (this.#db.run("UPDATE sandbox_workspaces SET host_id = ? WHERE id = ? AND state = 'running'", [claimed.hostId, row.id]).changes !== 1) refuse('WORKSPACE_CLOSED', 'the workspace closed during launch');
      own(claimed.hostId);
      this.#requireActive(this.#workspaceFor(row.id, use), use);
      if (!isolation.isCurrent(this.#o.clock)) refuse('ISOLATION_UNVERIFIED', 'the proof expired during launch');
      if (signal?.aborted) refuse('CANCELLED', 'the run was cancelled');
      launched = true;
      const end = await runGuest({ mountpoint: join(job, 'mnt'), toolchain: isolation.toolchain.path, tree: join(job, 'tree'), dependencies, controlGroups: claimed.paths, hostId: claimed.hostId, argv, env: GUEST_ENV, limits }, kill, this.#o.python);
      // Authority that ended during the last moments also makes the result unusable.
      stopped ??= this.#o.engine.recheck(use.receipt.entry.digest);
      const usage = groups.usage(claimed.group);
      clean = (process.getuid?.() !== 0 || (kill(), await allGone(claimed.hostId))) && await groups.destroy(claimed.group);
      if (!clean) stopped = 'CLEANUP_FAILED';
      return { end, stopped, usage };
    } finally {
      clearInterval(watch); clearTimeout(deadline); signal?.removeEventListener('abort', onCancel);
      if (claimed && !launched) clean = await groups.destroy(claimed.group);
      if (!claimed || clean) { own(0); this.#db.run("UPDATE sandbox_workspaces SET state = CASE state WHEN 'running' THEN 'ready' ELSE state END, host_id = NULL WHERE id = ?", [row.id]); }
      else this.#db.run("UPDATE sandbox_workspaces SET state = 'closing', closed_because = 'CLEANUP_FAILED' WHERE id = ?", [row.id]);
      this.#running.delete(row.id);
      finish();
    }
  }

  #problem(end: GuestEnd, outOfMemory: boolean): SandboxRefusal | null {
    if (end.timedOut) return 'TIMEOUT';
    if (end.outputExceeded) return 'OUTPUT_LIMIT';
    if (outOfMemory) return 'MEMORY_LIMIT'; // even with exit code 0: a killed child can hide a missing result
    if (end.problem === 'LAUNCHER_ENDED') return 'WORKER_CRASHED';
    if (!end.started) return 'SETUP_FAILED';
    if (end.exitCode === null) return 'WORKER_CRASHED';
    return end.exitCode === 0 ? null : 'COMMAND_FAILED';
  }

  #failed(signed: SignedRequest, use: Allowed | null, operation: string, startedAt: string, input: string, error: unknown, run: RunResult | null = null): Failure {
    const code = (error instanceof AxalError ? error.code : 'SETUP_FAILED') as SandboxRefusal | Denial;
    const message = error instanceof AxalError ? error.message : 'the sandbox failed'; // the original text could name a host path
    let receipt: Signed | null = null;
    try { receipt = this.#receipt(signed, use, operation, startedAt, input, { output: run ? digestOf(run.output) : null, effect: 'none', exitCode: run ? run.exitCode ?? -1 : null, error: { code, message } }); } catch { this.#o.engine.audit.append('sandbox', { verdict: 'refused', code, receiptId: null }); }
    return { ok: false, code, message, signed: receipt, run };
  }

  #receipt(signed: SignedRequest, use: Allowed | null, operation: string, startedAt: string, input: string, o: { output: string | null; effect: 'none' | 'confirmed'; exitCode?: number | null; error?: { code: string; message: string } }): Signed {
    const q = signed.request;
    const { clock, engine, signer } = this.#o;
    if (use && use.budgetKey !== null) engine.budget.settle(use.budgetKey, 0); // local compute is not billed; the reservation goes back
    const status = !o.error ? 'succeeded' : use ? 'failed' : 'refused';
    const reserved = use?.request.cost?.micros ?? 0;
    const now = nowUtc(clock);
    const receipt = seal<'OperationReceipt'>({
      kind: 'OperationReceipt', id: deriveId('rcp', operation, q.id, status, now, engine.audit.head()?.digest ?? null), project: engine.project, taskId: q.taskId, sourceSha: q.sourceSha, policyVersion: q.policyVersion, createdAt: now, actor: { type: 'tool', id: signer.principalId, profile: null }, links: [],
      operation, idempotencyKey: q.id, attempt: 1, status, effect: o.effect, startedAt, finishedAt: now, authorization: use ? linkTo('authorized_by', use.decision) : null, fence: q.fence, inputDigest: input, outputDigest: o.output, exitCode: o.exitCode ?? null,
      cost: reserved > 0 ? { currency: use?.request.cost?.currency ?? 'USD', state: 'released', reservedMicros: reserved, billedMicros: 0 } : FREE, error: o.error ? { ...o.error, retryable: false } : null, evidenceState: 'observed',
    });
    this.records.put(receipt);
    engine.audit.append('sandbox', { verdict: status, code: o.error?.code ?? null, operation, receiptId: receipt.id, receiptDigest: receipt.digest });
    return { receipt, attestation: attest(signer, { purpose: 'receipt', project: engine.project, digest: receipt.digest }, clock) };
  }
}
