import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Limits } from './contract.ts';

export const LAUNCHER = fileURLToPath(new URL('../../sandbox/launcher.py', import.meta.url));
export type GuestSpec = { mountpoint: string; toolchain: string; tree: string; dependencies: string | null; controlGroups: string[]; hostId: number; argv: string[]; env: Readonly<Record<string, string>>; limits: Limits };
export type GuestEnd = { started: boolean; exitCode: number | null; signal: number | null; timedOut: boolean; problem: string | null; stdout: Buffer; stderr: Buffer; outputExceeded: boolean };

/**
 * Starts the launcher and collects what the guest prints. `kill` must end every process of the guest;
 * it is called when the output limit is passed. The launcher gets no inherited environment.
 */
export function runGuest(spec: GuestSpec, kill: () => void, python = 'python3'): Promise<GuestEnd> {
  return new Promise((resolve) => {
    const child = spawn(python, ['-I', '-B', LAUNCHER], { env: { PATH: '/usr/local/bin:/usr/bin:/bin' }, cwd: '/', stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
    const [, stdout, stderr, report] = child.stdio;
    const kept: Record<'out' | 'err' | 'report', Buffer[]> = { out: [], err: [], report: [] };
    let size = 0;
    let outputExceeded = false;
    const collect = (name: 'out' | 'err') => (chunk: Buffer): void => {
      const room = spec.limits.outputBytes - size;
      size += chunk.byteLength;
      if (room > 0) kept[name].push(chunk.subarray(0, room));
      if (size > spec.limits.outputBytes && !outputExceeded) { outputExceeded = true; kill(); }
    };
    stdout?.on('data', collect('out'));
    stderr?.on('data', collect('err'));
    let reported = 0;
    (report as NodeJS.ReadableStream | null)?.on('data', (chunk: Buffer) => { reported += chunk.byteLength; if (reported <= 65_536) kept.report.push(chunk); });
    const end = (fallback: string): void => {
      let said: Partial<GuestEnd> = {};
      try { said = JSON.parse(Buffer.concat(kept.report).toString('utf8')) as Partial<GuestEnd>; } catch { said = { problem: fallback }; }
      resolve({ started: said.started === true, exitCode: said.exitCode ?? null, signal: said.signal ?? null, timedOut: said.timedOut === true, problem: said.problem ?? null, stdout: Buffer.concat(kept.out), stderr: Buffer.concat(kept.err), outputExceeded });
    };
    child.on('error', () => end('LAUNCHER_MISSING'));
    child.on('close', () => end('LAUNCHER_ENDED'));
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify(spec));
  });
}
