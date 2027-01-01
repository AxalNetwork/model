import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AxalError, compileSchema, digestOf, isUtc, nowUtc, type Clock } from '#shared';
import type { Check } from './status.ts';

const VERSION = 'axal.pilot-diagnostics/1';
const MAX_BYTES = 8192;
const MAX_AGE_MS = 86_400_000;
const INCIDENTS = {
  'service-unavailable': 'escalate', 'stale-snapshot': 'suspend', 'unsupported-claim': 'suspend',
  'wrong-scope': 'suspend', 'cost-stop': 'suspend', 'restore-failed': 'suspend',
} as const;
type Incident = keyof typeof INCIDENTS;
type ReviewAction = (typeof INCIDENTS)[Incident];
type SupportCheck = Pick<Check, 'name' | 'code' | 'state'>;
type SupportReport = {
  version: typeof VERSION; at: string; elapsedMs: number; incident: Incident; action: ReviewAction;
  nodeVersion: string | null; releaseDigest: string | null; backupDigest: string | null;
  checks: SupportCheck[]; digest: string;
};

const CODES = ['OK', 'NODE_UNSUPPORTED', 'STATE_MISSING', 'STORAGE_UNREADABLE', 'STORAGE_BUSY', 'STORAGE_CORRUPT',
  'MIGRATION_REQUIRED', 'SCHEMA_NEWER', 'SCHEMA_CHANGED', 'HALTED', 'PLANS_UNKNOWN'] as const satisfies readonly Check['code'][];
const NAMES = ['node', 'state', 'schema', 'halt', 'plans'] as const satisfies readonly Check['name'][];
const strict = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$(?![\\s\\S])' };
const optional = (value: object) => ({ anyOf: [value, { type: 'null' }] });
const semver = /^(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})$(?![\s\S])/;
const shape = compileSchema(strict({
  version: { const: VERSION }, at: { type: 'string', maxLength: 24 }, elapsedMs: { type: 'integer', minimum: 0, maximum: MAX_AGE_MS },
  incident: { enum: Object.keys(INCIDENTS) }, action: { enum: ['suspend', 'escalate'] },
  nodeVersion: optional({ type: 'string', pattern: semver.source }), releaseDigest: optional(digest), backupDigest: optional(digest),
  checks: { type: 'array', minItems: 2, maxItems: NAMES.length, items: strict({ name: { enum: NAMES }, state: { enum: ['ok', 'attention', 'failed'] }, code: { enum: CODES } }) }, digest,
}));

const unsafe = () => new AxalError('REPORT_UNSAFE', 'the support report is unreadable or fails the allowlist');

/** Local release lookup. Do not copy the repository path or the commit identifier into the export. */
export function localReleaseDigest(): string | null {
  try {
    const cwd = fileURLToPath(new URL('../../', import.meta.url));
    const commit = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim();
    return /^[0-9a-f]{40}$/.test(commit) ? digestOf({ commit }) : null;
  } catch { return null; }
}

/** Review input only. Pausing an affected service stays an explicit operator action. */
export function supportReport(input: {
  incident: string; checks: readonly Check[]; elapsedMs: number; node: string;
  releaseDigest: string | null; backupDigest: string | null; clock: Clock;
}): SupportReport {
  if (!Object.hasOwn(INCIDENTS, input.incident)) throw new AxalError('USAGE', 'choose a documented incident code');
  const incident = input.incident as Incident;
  const checks = input.checks.map(({ name, code, state }) => ({ name, code, state }));
  const action = actionFor(incident, checks);
  const body = { version: VERSION, at: nowUtc(input.clock), elapsedMs: input.elapsedMs, incident, action,
    nodeVersion: semver.test(input.node) ? input.node : null, releaseDigest: input.releaseDigest, backupDigest: input.backupDigest, checks,
  };
  return checkReport({ ...body, digest: digestOf(body) }, input.clock);
}

function actionFor(incident: Incident, checks: readonly SupportCheck[]): ReviewAction {
  return checks.some(c => c.state === 'failed' || c.code === 'HALTED' || c.code === 'PLANS_UNKNOWN') ? 'suspend' : INCIDENTS[incident];
}

function checkReport(value: unknown, clock: Clock): SupportReport {
  if (shape(value).length) throw unsafe();
  const report = value as SupportReport;
  const { digest: expected, ...body } = report;
  const names = new Set(report.checks.map(check => check.name));
  if (!isUtc(report.at) || names.size !== report.checks.length || !names.has('node') || !names.has('state') ||
      body.action !== actionFor(body.incident, body.checks) || digestOf(body) !== expected || Buffer.byteLength(JSON.stringify(value)) > MAX_BYTES) throw unsafe();
  const age = clock.nowMs() - Date.parse(report.at);
  if (age < 0 || age > MAX_AGE_MS) throw new AxalError('REPORT_STALE', 'collect a current support report');
  return report;
}

/** Import only a bounded regular file. Failure details never echo file content or local paths. */
export function readSupportReport(path: string, clock: Clock): SupportReport {
  let value: unknown;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.size > MAX_BYTES) throw unsafe();
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let total = 0;
      while (total < bytes.length) {
        const n = readSync(fd, bytes, total, bytes.length - total, null);
        if (!n) break;
        total += n;
      }
      if (total > MAX_BYTES) throw unsafe();
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total)));
    } finally { closeSync(fd); }
  } catch { throw unsafe(); }
  return checkReport(value, clock);
}
