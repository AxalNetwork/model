/** Synthetic repositories, signed requests and one isolation proof per test process. Never use this outside tests. */
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManualClock, openDatabase, sha256, type Database } from '#shared';
import type { CapabilityGrant } from '../../security/index.ts';
import { signerOf, SOURCE_SHA, START, World, type SyntheticPrincipal } from '../../security/testing.ts';
import {
  DependencyCache, inventoryDigest, JUDGE_COMMAND, modulesOf, SandboxExecutor, sandboxRequestId, snapshotOf, ToolchainStore, verifyIsolation,
  type Isolation, type IsolationReport, type JudgeCase, type JudgeInventory, type RunIntent, type Snapshot, type WorkspaceSpec,
} from './index.ts';

const temporary = new Set<string>();
process.on('exit', () => { for (const path of temporary) rmSync(path, { recursive: true, force: true }); });
export function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'axal-sandbox-'));
  chmodSync(root, 0o755);
  temporary.add(root);
  return root;
}

export const FILES: Record<string, string> = {
  'src/add.mjs': 'export const add = (a, b) => a - b;\n', // the synthetic bug
  'src/keep.mjs': 'export const keep = 1;\n',
  'test/add.test.mjs': "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from '../src/add.mjs';\ntest('adds', () => assert.equal(add(2, 3), 5));\n",
};
export const FIXED = 'export const add = (a, b) => a + b;\n';
export const snapshot = (files: Record<string, string> = FILES): Snapshot => snapshotOf(Object.entries(files).map(([path, text]) => ({ path, content: Buffer.from(text), executable: false })));

let proof: Promise<{ isolation: Isolation | null; report: IsolationReport }> | null = null;
/** Measured on this machine, once. */
export function measuredIsolation(): NonNullable<typeof proof> {
  return proof ??= (() => { const root = temporaryRoot(); return verifyIsolation({ root, clock: new ManualClock(START), toolchain: () => new ToolchainStore(root).build() }); })();
}
/** Why tests that run code are skipped, or false. CI must set AXAL_REQUIRE_SANDBOX=1, and then this throws instead. */
export async function sandboxSkip(): Promise<string | false> {
  const { isolation, report } = await measuredIsolation();
  if (isolation) return false;
  const reason = `isolation is not verified here: ${report.checks.filter((c) => !c.passed).map((c) => `${c.name} ${c.detail}`).join('; ')}`;
  if (process.env['AXAL_REQUIRE_SANDBOX'] === '1') throw new Error(reason);
  return reason;
}

export class SandboxWorld {
  readonly world: World;
  readonly root: string;
  readonly executor: SandboxExecutor;
  readonly dependencies: DependencyCache;
  readonly grants = new Map<string, CapabilityGrant>();
  readonly inventories = new Map<string, JudgeInventory>();

  constructor(options: { isolation?: Isolation | null; root?: string; db?: Database; world?: World; python?: string } = {}) {
    this.root = options.root ?? temporaryRoot();
    this.world = options.world ?? new World(options.db ? { db: options.db } : {});
    const { db, clock, engine } = this.world;
    this.dependencies = new DependencyCache(this.root, engine, clock);
    this.executor = new SandboxExecutor({ db, clock, engine, root: this.root, dependencies: this.dependencies, signer: signerOf('tool:test-runner'), isolation: options.isolation ?? null, inventories: (digest) => this.inventories.get(digest) ?? null, recheckEveryMs: 25, ...(options.python ? { python: options.python } : {}) });
  }
  static async isolated(options: ConstructorParameters<typeof SandboxWorld>[0] = {}): Promise<SandboxWorld> { return new SandboxWorld({ ...options, isolation: (await measuredIsolation()).isolation }); }

  grant(who: SyntheticPrincipal): CapabilityGrant {
    const known = this.grants.get(who) ?? this.world.issue(who, {
      capabilities: ['sandbox.create', 'patch.write', 'sandbox.exec'], dataClasses: ['public_source', 'task_state'], maxUses: 1000,
      resources: [{ type: 'snapshot', id: SOURCE_SHA }, { type: 'path', id: 'src/' }, { type: 'path', id: 'test/' }, { type: 'command', id: 'node.test' }, { type: 'command', id: 'node.check' }, { type: 'command', id: JUDGE_COMMAND }],
    }).grant;
    this.grants.set(who, known);
    return known;
  }
  /** A tick between requests, so that repeating an intent makes a new request. */
  signed(operation: 'create' | 'write' | 'run', intent: unknown, capability: string, resource: { type: 'snapshot' | 'path' | 'command'; id: string }, who: SyntheticPrincipal = 'agent:writer-1', fence = this.world.fence.current?.fence ?? 1) {
    this.world.clock.advance(1);
    const w = this.world;
    const issuedAt = w.now();
    return w.signRequest(w.request(this.grant(who), capability, { ...resource, dataClass: resource.type === 'command' ? 'task_state' : 'public_source' }, { id: sandboxRequestId(operation, intent, issuedAt), issuedAt, fence, cost: operation === 'run' ? { currency: 'USD', micros: 100 } : null }));
  }
  create(over: Partial<WorkspaceSpec> = {}, files: Snapshot = snapshot(), who?: SyntheticPrincipal) {
    const spec: WorkspaceSpec = { writePaths: ['src/'], ttlMs: 600_000, dependencies: null, ...over };
    return this.executor.create({ signed: this.signed('create', { treeDigest: files.treeDigest, spec }, 'sandbox.create', { type: 'snapshot', id: SOURCE_SHA }, who), spec, snapshot: files });
  }
  /** Creates a workspace and fails the test if that is refused. */
  async opened(over: Partial<WorkspaceSpec> = {}, files: Snapshot = snapshot()): Promise<string> {
    const made = await this.create(over, files);
    if (!made.ok) throw new Error(`the workspace was refused: ${made.code}`);
    return made.workspaceId;
  }
  write(workspaceId: string, path: string, text: string | null, base: string | null, who?: SyntheticPrincipal) {
    const content = text === null ? null : Buffer.from(text);
    const baseDigest = base === null ? null : sha256(base);
    const intent = { workspaceId, path, contentDigest: content === null ? null : sha256(content), executable: false, baseDigest };
    return this.executor.write({ signed: this.signed('write', intent, 'patch.write', { type: 'path', id: path }, who), workspaceId, path, content, baseDigest });
  }
  run(workspaceId: string, over: Partial<RunIntent> = {}, signal?: AbortSignal, who?: SyntheticPrincipal) {
    const intent: RunIntent = { workspaceId, commandId: 'node.test', files: ['test/add.test.mjs'], limits: {}, ...over };
    return this.executor.run({ signed: this.signed('run', intent, 'sandbox.exec', { type: 'command', id: intent.commandId }, who), ...intent }, signal);
  }
  /** Keeps an inventory on the host and asks its questions in the guest. */
  judge(workspaceId: string, cases: JudgeCase[], over: Partial<RunIntent> = {}, programs?: Record<string, string>) {
    const inventory: JudgeInventory = { schemaVersion: 'axal.judge/1', salt: 'synthetic-salt-'.padEnd(40, '0'), ...(programs ? { programs } : {}), cases };
    const digest = inventoryDigest(inventory);
    this.inventories.set(digest, inventory);
    return this.run(workspaceId, { commandId: JUDGE_COMMAND, files: modulesOf(inventory), inventory: digest, ...over });
  }
  /** Runs one program as a job and returns the answer. The program is a test file, because nothing else can run. */
  async job(source: string, limits: RunIntent['limits'] = {}, signal?: AbortSignal) {
    const id = await this.opened({}, snapshot({ 'job.test.mjs': source }));
    const answer = await this.run(id, { files: ['job.test.mjs'], limits }, signal);
    return { id, answer };
  }
}
export const fileDatabase = (path: string, clock: ManualClock): Database => openDatabase(path, { clock });
