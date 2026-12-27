/**
 * Closed codes from the output of a tool (#20). The text itself is never returned or stored: only a code, and values that
 * have the shape of a path, an error number, a module name or a column name. A line of another shape gives nothing.
 */
import { posix } from 'node:path';
import type { FailureSignature } from './contract.ts';

const PATH = String.raw`(?:[\w@.()[\]-]+\/)*[\w@.()[\]-]+\.\w+`;
const NAME = String.raw`[\w$@./-]{1,120}`;
type Found = Omit<FailureSignature, 'jobId' | 'step'>;
const COMPILER = new RegExp(String.raw`^(${PATH})[(:](\d+)[,:]\d+\)?(?: -|:) error (TS\d+):`);
const PLAIN: [RegExp, (match: RegExpExecArray) => Found][] = [
  [new RegExp(String.raw`^FAILED (${PATH}\.py)::`), ([, path]) => ({ code: 'assertion', subject: path! })],
  [new RegExp(String.raw`Could not resolve "(${NAME})"(?: from "?(${PATH})"?)?`), ([, name, from]) => ({ code: 'module-not-found', subject: from ? `${name} from ${from}` : name! })],
  [new RegExp(String.raw`No matching export in "(${PATH})" for import "([\w$]+)"`), ([, path, name]) => ({ code: 'bundle-error', subject: `${name} of ${path}` })],
  [/^npm (?:ERR!|error) code (ERESOLVE|EUSAGE|ETARGET|EINTEGRITY|EBADENGINE)$/, ([, code]) => ({ code: 'install-error', subject: code! })],
  [/^npm (?:ERR!|error) code (ENOTFOUND|ETIMEDOUT|ECONNRESET|E5\d\d)$/, ([, code]) => ({ code: 'registry-unreachable', subject: code! })],
  [/(?:^|\s)([\w.-]+\.sql): (?:near "|no such |duplicate column|table \S+ already exists|UNIQUE constraint|NOT NULL constraint)/, ([, file]) => ({ code: 'migration-apply', subject: file! })],
  [/JavaScript heap out of memory/, () => ({ code: 'out-of-memory', subject: 'node' })],
  [/\bENOSPC\b|No space left on device/, () => ({ code: 'no-space', subject: 'disk' })],
];

export interface SignatureOptions { jobId: number; step: string | null; /** The folder of the checkout on the runner. Cut from every path. */ root?: string; limit?: number }

/** At most `limit` signatures, first seen first. The rest of the text is dropped here. Reads tsc, node --test, esbuild, npm and pytest. */
export function readSignatures(text: string, options: SignatureOptions): FailureSignature[] {
  const limit = options.limit ?? 50;
  const out = new Map<string, FailureSignature>();
  const put = (found: Found): void => { const key = `${found.code} ${found.subject}${found.line ? `:${found.line}` : ''}`; if (out.size < limit && !out.has(key)) out.set(key, { jobId: options.jobId, step: options.step, ...found }); };
  /** A path of the repository, or null. A path of the machine that is not in the checkout is never passed on. */
  const inside = (raw: string): string | null => {
    let path = raw.replace(/^file:\/\//, '');
    if (options.root && path.startsWith(`${options.root}/`)) path = path.slice(options.root.length + 1);
    path = path.replace(/^\/home\/runner\/work\/[^/]+\/[^/]+\//, '');
    return path.startsWith('/') || path.startsWith('..') || path.includes('node_modules/') || !new RegExp(`^${PATH}$`).test(path) ? null : path;
  };
  let at: string | null = null; // the file that node named just before an error of loading
  let test: Found | null = null; // the failed test whose details are being read
  const close = (): void => { if (test) put(test); test = null; };
  for (const raw of text.slice(0, 8_000_000).split('\n')) {
    // Colour codes, and the time that GitHub puts in front of a line.
    const line = raw.replace(/\u001b\[[0-9;]*m/g, '').replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /, '').replace(/^\s*#\s/, '').trim();
    if (line.length > 2000) continue;
    const compiler = COMPILER.exec(line);
    if (compiler) { put({ code: 'ts-error', subject: `${compiler[3]} ${compiler[1]}:${compiler[2]}` }); continue; }
    if (/^not ok \d+/.test(line)) { close(); test = { code: 'assertion', subject: '' }; continue; }
    if (test) {
      const place = /^location: '(.+):(\d+):(\d+)'$/.exec(line);
      if (place) { const path = inside(place[1]!); if (path) test = { ...test, subject: path, ...(place[2] === '1' && place[3] === '1' ? {} : { line: Number(place[2]) }) }; else test = null; continue; }
      const missing = /no such (?:table|column): (?:\w+\.)*(\w{1,80})\b|has no column named (\w{1,80})/.exec(line);
      if (missing) test.missing = (missing[1] ?? missing[2])!;
      const frame = /\(?(file:\/\/\/[^\s)]+?):\d+:\d+\)?$/.exec(line);
      const path = frame && inside(frame[1]!);
      if (path && !test.frames?.includes(path) && (test.frames?.length ?? 0) < 20) test.frames = [...(test.frames ?? []), path];
      if (line === '...') { if (test.subject) close(); else test = null; }
      // A group of tests fails because a test in it failed. That test is on a line of its own.
      if (/^failureType: 'subtestsFailed'$/.test(line)) test = null;
      continue;
    }
    const file = /^(file:\/\/\/\S+?):\d+$/.exec(line);
    if (file) { at = inside(file[1]!); continue; }
    const lost = new RegExp(String.raw`The requested module '(${NAME})' does not provide an export named '([\w$]+)'`).exec(line);
    if (lost) { if (at) put({ code: 'bundle-error', subject: `${lost[2]} of ${lost[1]!.startsWith('.') ? posix.join(posix.dirname(at), lost[1]!) : lost[1]} from ${at}` }); continue; }
    const none = /Cannot find (?:module|package) '([^'\s]{1,300})' imported from (\S{1,300})$/.exec(line);
    if (none) { const from = inside(none[2]!); const name = none[1]!.startsWith('/') ? inside(none[1]!) : none[1]!; if (from && name) put({ code: 'module-not-found', subject: `${name} from ${from}` }); continue; }
    for (const [pattern, make] of PLAIN) { const match = pattern.exec(line); if (match) { put(make(match)); break; } }
  }
  close();
  return [...out.values()];
}
