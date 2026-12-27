import { AxalError, digestOf, type Sha256Digest } from '#shared';
import { isSafePath, requestId } from '../../security/index.ts';
import { REPORTER_URL } from './tests.ts';

export const SANDBOX_REFUSALS = [
  'ISOLATION_UNVERIFIED', 'SPEC_INVALID', 'REQUEST_MISMATCH', 'SNAPSHOT_INVALID', 'SNAPSHOT_CHANGED', 'SYMLINK_REFUSED', 'WORKSPACE_UNKNOWN', 'WORKSPACE_BUSY', 'WORKSPACE_EXPIRED', 'WORKSPACE_CLOSED', 'FENCE_STALE',
  'PATH_NOT_GRANTED', 'WRITE_CONFLICT', 'STORAGE_LIMIT', 'TREE_TAMPERED', 'COMMAND_UNKNOWN', 'ARGUMENTS_INVALID', 'DEPENDENCY_MISSING', 'DEPENDENCY_REVOKED', 'DEPENDENCY_CHANGED', 'TOOLCHAIN_CHANGED',
  'SETUP_FAILED', 'WORKER_CRASHED', 'TIMEOUT', 'CANCELLED', 'OUTPUT_LIMIT', 'MEMORY_LIMIT', 'COMMAND_FAILED', 'TESTS_NOT_PROVEN', 'ANSWERS_MISSING', 'ANSWERS_WRONG', 'CLEANUP_FAILED',
] as const;
export type SandboxRefusal = (typeof SANDBOX_REFUSALS)[number];
export const refuse = (code: SandboxRefusal, message: string): never => { throw new AxalError(code, message); };

/** Ceilings of one run. Each has a hard maximum, so a caller cannot ask for an unlimited job. */
export type Limits = { wallMs: number; cpuSeconds: number; cpuPercent: number; memoryBytes: number; processes: number; openFiles: number; storageBytes: number; files: number; outputBytes: number };
const MIB = 1024 * 1024;
export const DEFAULT_LIMITS: Limits = { wallMs: 60_000, cpuSeconds: 60, cpuPercent: 100, memoryBytes: 512 * MIB, processes: 128, openFiles: 512, storageBytes: 64 * MIB, files: 10_000, outputBytes: MIB };
export const MAX_LIMITS: Limits = { wallMs: 600_000, cpuSeconds: 1200, cpuPercent: 400, memoryBytes: 4096 * MIB, processes: 512, openFiles: 4096, storageBytes: 1024 * MIB, files: 100_000, outputBytes: 8 * MIB };
export function limitsOf(asked: Partial<Limits> = {}): Limits {
  const limits = { ...DEFAULT_LIMITS, ...asked };
  for (const name of Object.keys(limits) as (keyof Limits)[]) if (!(name in MAX_LIMITS) || !Number.isSafeInteger(limits[name]) || limits[name] < 1 || limits[name] > MAX_LIMITS[name]) refuse('SPEC_INVALID', `the limit ${name} is out of range`);
  return limits;
}

export type SnapshotFile = { path: string; content: Buffer; executable: boolean };
export type Snapshot = { files: SnapshotFile[]; treeDigest: string };
export type ManifestEntry = { path: string; digest: string; executable: boolean };

/** Digest of a tree: its sorted paths, content digests and executable bits. */
export const treeDigestOf = (entries: readonly ManifestEntry[]): Sha256Digest => digestOf([...entries].sort((a, b) => (a.path < b.path ? -1 : 1)).map((e) => [e.path, e.digest, e.executable]));

/** What a job changed, relative to its base. This digest is what a reviewer reviews and a person approves. */
export type PatchManifest = { schemaVersion: '1.0.0'; kind: 'PatchManifest'; sourceSha: string; baseTreeDigest: string; files: { path: string; before: string | null; after: string | null; executable: boolean }[] };
export type Patch = { manifest: PatchManifest; digest: string; contents: Map<string, Buffer> };

/**
 * The commands that can run. There is no shell in the guest, and a caller chooses an id and file
 * names, never a program or an option.
 */
export const COMMANDS = {
  'node.test': { maxFiles: 50, pattern: /\.test\.(?:js|mjs|cjs)$/, argv: (files: string[]) => ['--test', '--test-reporter=tap', '--test-reporter-destination=stdout', `--test-reporter=${REPORTER_URL}`, '--test-reporter-destination=stderr', ...files] },
  'node.check': { maxFiles: 1, pattern: /\.(?:js|mjs|cjs)$/, argv: (files: string[]) => ['--check', ...files] },
} as const satisfies Record<string, { maxFiles: number; pattern: RegExp; argv: (files: string[]) => string[] }>;
export type CommandId = keyof typeof COMMANDS;

/** The guest's whole environment. Nothing is inherited. */
export const GUEST_ENV: Readonly<Record<string, string>> = { PATH: '/toolchain/bin', HOME: '/tmp', TMPDIR: '/tmp', LANG: 'C.UTF-8', LD_LIBRARY_PATH: '/toolchain/lib', NODE_ENV: 'test', NO_COLOR: '1' };

export function commandLine(commandId: string, files: readonly string[]): string[] {
  const command = Object.hasOwn(COMMANDS, commandId) ? COMMANDS[commandId as CommandId] : refuse('COMMAND_UNKNOWN', 'this command is not on the list');
  if (files.length < 1 || files.length > command.maxFiles || files.some((f) => !isSafePath(f) || !command.pattern.test(f))) refuse('ARGUMENTS_INVALID', 'the command takes repository files of its own kind only');
  // The absolute path also means that no file name can be read as an option.
  return ['/toolchain/bin/node', ...command.argv(files.map((f) => `/work/${f}`))];
}

/** Signing the request id signs the whole intent, because the id is derived from it. */
export const sandboxRequestId = (operation: 'create' | 'write' | 'run', intent: unknown, issuedAt: string): string => requestId(`sandbox.${operation}`, digestOf(intent), issuedAt);
