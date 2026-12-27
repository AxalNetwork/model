/**
 * StudioOS's own working rules, read from its files at the pinned commit. A
 * rule applies only while the text that states it is still there; otherwise it
 * is null and the plan says so. The scripts named here are read, never run.
 */
import { digestOf } from '#shared';
import type { Manifest } from '../../mirror/index.ts';
import type { ClaimState, Convention, IssueFacts, StudioConventions } from './contract.ts';
import { spanRef, type ReadText } from './facts.ts';
import { isPath } from './intake.ts';

const AGENTS = 'AGENTS.md';
const COORDINATOR = 'scripts/lib/coordinator.mjs';
export const CONVENTION_FILES = [AGENTS, COORDINATOR, 'scripts/lib/claims.mjs', '.github/pull_request_template.md'] as const;

export function readConventions(manifest: Manifest, read: ReadText): StudioConventions {
  const entries = new Map(manifest.entries.map((entry) => [entry.path, entry]));
  /** Lines wrap, so any white space in the needle matches any in the file. */
  const find = (path: string, needle: RegExp | string): { match: RegExpExecArray; ref: Convention<unknown>['ref'] } | null => {
    const text = read(path);
    const entry = entries.get(path);
    if (text === null || !entry) return null;
    const pattern = typeof needle === 'string' ? new RegExp(needle.split(' ').map((word) => word.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')).join('\\s+')) : needle;
    const match = pattern.exec(text);
    return match ? { match, ref: spanRef(manifest, entry, text, match.index, match.index + match[0].length) } : null;
  };
  const says = (path: string, needle: string): Convention<true> | null => { const hit = find(path, needle); return hit && { value: true, ref: hit.ref }; };
  const read1 = <T>(path: string, needle: RegExp, value: (match: RegExpExecArray) => T | null): Convention<T> | null => { const hit = find(path, needle); const got = hit && value(hit.match); return hit && got !== null ? { value: got, ref: hit.ref } : null; };
  const list = (text: string): string[] => [...text.matchAll(/'([^'\n]{1,80})'/g)].map((match) => match[1]!);

  const template = read('.github/pull_request_template.md');
  const rules: Omit<StudioConventions, 'digest'> = {
    commit: manifest.commit,
    slots: read1(AGENTS, /standard\s+slots,\s+`S(\d\d)`\s+to\s+`S(\d\d)`/, (m) => ({ first: Number(m[1]), last: Number(m[2]) })),
    excludedSlots: read1(COORDINATOR, /export const SLOT_EXCLUDE = \[([^\]]*)\]/, (m) => list(m[1]!)),
    states: read1(COORDINATOR, /export const STATES = \[([^\]]*)\]/, (m) => { const states = list(m[1]!); return states.length ? states : null; }),
    expiredStillHeld: says(AGENTS, 'An expired ref remains held until its holder releases it'),
    onlyCoordinatorMakesReady: says(AGENTS, 'only Session 1 makes a task ready'),
    filesHaveOneOwner: says(AGENTS, 'Never edit files that another open issue or PR owns'),
    migrationName: read1(AGENTS, /`(YYYYMMDDHHMM_<issue>_<slug>\.sql)`/, (m) => m[1]!),
    appliedMigrationsFrozen: says(AGENTS, 'Never edit an applied migration'),
    decisionFile: read1(AGENTS, /`(documentation\/architecture\/decisions\/D<n>\.md)`/, (m) => m[1]!),
    changelogReserved: says(AGENTS, 'A task PR never edits `CHANGELOG.md`'),
    generatedNotCommitted: read1(AGENTS, /\*\*Never commit the generated files\*\*[^:]{0,40}:([\s\S]{0,300}?)are gitignored/, (m) => { const names = [...m[1]!.matchAll(/`([^`]+)`/g)].map((name) => name[1]!); return names.length ? names : null; }),
    workerFirst: says(AGENTS, '**Worker first.** Production is the Worker in `cloudflare-worker/`'),
    screenNeedsDesign: says(AGENTS, 'When a task needs a screen and no canvas under `design/` covers it'),
    narrowestRole: says(AGENTS, "A route that reaches another user's data is gated on the narrowest role that needs it"),
    actorRecorded: says(AGENTS, "A route that writes on someone else's behalf records the actor"),
    sqlBound: says(AGENTS, 'Anything from a request that reaches SQL is bound, never interpolated'),
    testCommand: read1(AGENTS, /Run\s+`(npm run test:drift)/, (m) => m[1]!),
    pullTemplate: read1('.github/pull_request_template.md', /^## .+$/m, () => (template?.match(/^## .+$/gm) ?? []).map((line) => line.slice(3).trim())),
  };
  // Line numbers and the commit may move without a rule changing.
  const values = Object.fromEntries(Object.entries(rules).filter(([key]) => key !== 'commit').map(([key, rule]) => [key, rule === null || typeof rule === 'string' ? null : (rule as Convention<unknown>).value]));
  return { ...rules, digest: digestOf(values) };
}

export const missingConventions = (rules: StudioConventions): string[] => Object.entries(rules).filter(([, value]) => value === null).map(([key]) => key).sort();

/** The JSON of a `claim/<issue>` ref, by the rules of `scripts/lib/claims.mjs`. Anything else is unknown, never free. */
export function readClaim(issue: number, message: string, asOf: string): ClaimState {
  const unknown = (reason: string): ClaimState => ({ issue, state: 'unknown', reason });
  let value: unknown;
  try { value = message.length > 4_096 ? null : JSON.parse(message); } catch { return unknown('the claim ref holds no readable claim'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return unknown('the claim ref holds no readable claim');
  const claim = value as Record<string, unknown>;
  const text = (field: unknown): boolean => typeof field === 'string' && field.length > 0 && field.length <= 200;
  const at = typeof claim['at'] === 'string' ? Date.parse(claim['at']) : NaN;
  const ttl = claim['ttlHours'];
  if (claim['version'] !== 1 || !text(claim['slot']) || !text(claim['agent']) || !text(claim['session']) || !Number.isFinite(at) || typeof ttl !== 'number' || !(ttl > 0 && ttl <= 168)) return unknown('the claim is not in the known form');
  if (claim['issue'] !== issue) return unknown('the claim names another issue');
  const slot = String(claim['slot']).toUpperCase();
  // The session URL and the agent's name are not needed, so they are not kept.
  return { issue, state: 'held', slot: /^S\d{2}$/.test(slot) || slot === 'CHATGPTPRO' ? slot : 'unrecognised', at: new Date(at).toISOString(), ttlHours: ttl, expired: Date.parse(asOf) >= at + ttl * 3_600_000 };
}

export const MARKER = /<!-- axal-plan:v1 key=(sha256:[0-9a-f]{64}) body=(sha256:[0-9a-f]{64}) commit=[0-9a-f]{40} -->/;

const LIST = /^[\s:—–-]*((?:#[1-9]\d{0,8}(?:\s*,?\s*(?:and|&)\s*|\s*,\s*|\s+)?){1,40})/;
/**
 * The issues that this one waits for, as people write it: `Depends on #1, #2`, `**Dependencies** — #1 and #2`, `Blocked by: #3`.
 * `unclear` when the text speaks of a dependency and names it in other words. The issue is then not free to start as far as is known.
 */
function statedWaits(lines: readonly string[]): { on: number[]; unclear: boolean } {
  const on = new Set<number>();
  let unclear = false;
  // A section about dependencies counts as clear once it names one, or says that there is none.
  let section: 'none' | 'open' | 'settled' = 'none';
  const close = (): void => { if (section === 'open') unclear = true; section = 'none'; };
  for (const raw of lines) {
    const line = raw.replace(/\*\*|__/g, '').replace(/\[(#\d{1,9})\]\([^)]{0,400}\)/g, '$1');
    if (/^\s{0,3}#{1,6}\s/.test(raw)) { close(); if (/\bdependenc/i.test(line)) section = 'open'; continue; }
    if (section === 'open' && /\bno (?:preceding|blocking|open|other)\b|\bnone\b|\bcan start (?:now|immediately)\b|\bno dependenc/i.test(line)) section = 'settled';
    for (const match of line.matchAll(/(?:\b(?:depends on|blocked by|waits? (?:on|for))|^\s*(?:[-*+]\s+)?dependencies(?=\s*[:—–-]))/gi)) {
      const rest = line.slice(match.index + match[0].length);
      const list = LIST.exec(rest)?.[1];
      if (list) { for (const hit of list.matchAll(/#(\d+)/g)) on.add(Number(hit[1])); if (section === 'open') section = 'settled'; }
      else if (/^[^.]{0,200}#\d/.test(rest) || !/\b(?:none|nothing|no)\b/i.test(rest.slice(0, 20)) && /^\s*(?:[-*+]\s+)?(?:depends on|blocked by|dependencies)\b/i.test(line)) unclear = true;
    }
  }
  close();
  return { on: [...on].sort((a, b) => a - b), unclear };
}

/** What planning needs from an issue body. The caller drops the body afterwards. */
export function issueFacts(body: string): IssueFacts {
  if (body.length > 256 * 1024) body = body.slice(0, 256 * 1024);
  const marker = MARKER.exec(body);
  const visible = body.replace(/<!--[\s\S]*?-->/g, '').split('\n').filter((line) => !/^\s*>/.test(line));
  const text = visible.join('\n');
  const waits = statedWaits(visible);
  const owned = new Set<string>();
  let inside = false;
  for (const whole of visible) {
    // `**Own** src/x/ and src/y/ in owner/name.` says in one sentence what a section says elsewhere.
    const sentence = /^\s*\*\*Owns?:?\*\*:?\s+(.{1,2000}?)(?:\s+in\s+[\w.-]+\/[\w.-]+)?[.;](?:\s|$)/.exec(whole)?.[1];
    const line = sentence ?? whole;
    if (sentence !== undefined) inside = true;
    if (/^\s{0,3}#{1,6}\s/.test(line) || /^\s*\*\*[^*]{1,80}\*\*:?\s*$/.test(line)) { inside = /files owned|owns/i.test(line); continue; }
    if (!inside) continue;
    for (const raw of line.split(/[\s`'"()<>,;]+/)) {
      const token = raw.replace(/[.:]+$/, '').replace(/\/\*{1,2}$/, '/');
      if (isPath(token)) owned.add(token);
      else if (/^[\w.@-]+(?:\/[\w.@-]+)*\/$/.test(token) && token.length <= 400 && !token.split('/').includes('..')) owned.add(token);
    }
  }
  const number = (pattern: RegExp): number | null => { const match = pattern.exec(text); return match ? Number(match[1]) : null; };
  return {
    ownedPaths: [...owned].sort(), plan: marker ? { key: marker[1]!, body: marker[2]! } : null,
    supersededBy: number(/\b(?:superseded|replaced) by (?:issue )?#([1-9]\d{0,8})\b/i), partOf: number(/\b(?:part|child) of #([1-9]\d{0,8})\b/i),
dependsOn: waits.on, ...(waits.unclear ? { dependsUnclear: true as const } : {}),
  };
}
