/**
 * Reads observations that were stored earlier, across identifier versions (#218). An original is never
 * changed: the answer is made anew from the originals each time, so repeating, reordering or restarting changes nothing.
 */
import { verify, type KeyObject } from 'node:crypto';
import { AxalError, compileSchema, deriveId, digestOf, sha256, type Sha256Digest } from '../contracts.ts';
import { ENVIRONMENT_OBSERVATION_SCHEMA, environmentObservationId, OBSERVATION_SCHEMA, observationId, UNKNOWN_REASONS, type Observation } from './observation.ts';
import { RESOURCE_KINDS } from './port.ts';
import type { ResourceRef } from './scope.ts';

/** Until version 2, two environments with the same alias shared one identifier. */
export const LEGACY_OBSERVATION_SCHEMA = 'axal.cloudflare.observation/1' as const;
export const RECEIPT_SCHEMA = 'axal.cloudflare.observation-receipt/1' as const;
export const ALIAS_SCHEMA = 'axal.cloudflare.observation-alias/2' as const;
type Environment = ResourceRef['environment'];
/** A record of version 1. Its identifier does not cover the environment, so the environment alone proves nothing. */
export type LegacyObservation = Omit<Observation, 'schemaVersion' | 'resource'> & { schemaVersion: typeof LEGACY_OBSERVATION_SCHEMA; resource: Omit<ResourceRef, 'environment'> & { environment?: Environment } };
export type EnvironmentObservation = Omit<Observation, 'schemaVersion'> & { schemaVersion: typeof ENVIRONMENT_OBSERVATION_SCHEMA };
export const legacyObservationId = ({ signal, metric, resource: r, labels, window, freshness }: Pick<LegacyObservation, 'signal' | 'metric' | 'resource' | 'labels' | 'window' | 'freshness'>): string =>
  deriveId('obs', signal, metric, r.account, r.alias, { ...labels }, window.from, window.to, freshness.readAt);

/** What a session was allowed to read when it wrote these records, signed by the host. `records` are digests of the exact stored text. */
export type ReceiptStatement = { schemaVersion: typeof RECEIPT_SCHEMA; scope: ResourceRef[]; records: Sha256Digest[] };
/** `text` is what was signed, byte for byte. `signature` is Ed25519 in base64url. */
export type SignedReceipt = { text: string; keyId: string; signature: string };
/** Says which new identifier an old one became, and why the environment is known. The old record stays where it is. */
export type IdentityAlias = { schemaVersion: typeof ALIAS_SCHEMA; from: { schema: LegacyObservation['schemaVersion'] | EnvironmentObservation['schemaVersion']; id: string }; to: { schema: typeof OBSERVATION_SCHEMA; id: string }; original: Sha256Digest; receipts: Sha256Digest[]; environment: Environment; /** What the old record said itself. */ stated: Environment | null };

export type WithheldReason =
  | 'RECORD_INVALID' // not a record of either version, or not written the way this module writes
  | 'ID_MISMATCH' // the identifier does not belong to the content
  | 'RECEIPT_MISSING' // an old version, and no valid receipt covers these exact bytes. A changed record ends here as well
  | 'ENVIRONMENT_MISSING' // the signed scope does not name the resource
  | 'ENVIRONMENT_AMBIGUOUS' // the signed scopes name it in two environments
  | 'ENVIRONMENT_CONTRADICTED' // the record says something else than the signed scope
  | 'ID_CONTESTED'; // one identifier, old or new, stands for two contents
/** A record that proves nothing. `about` is null when not even its resource and window can be trusted. */
export type Withheld = { original: Sha256Digest; id: string | null; reason: WithheldReason; about: { account: string; resource: string; kind: ResourceRef['kind'] | null; environment: Environment | null; signal: string; metric: string; window: Observation['window'] } | null };
export type Reconciled = {
  /** Current records and older records whose full scope is signed. One entry for each measurement. */
  observations: Observation[]; aliases: IdentityAlias[]; withheld: Withheld[];
  /** Receipts that are malformed, unsigned or signed by an unknown key. */ invalidReceipts: Sha256Digest[];
  /** Covers everything above. The same originals give the same digest in any order and after any number of repeats. */ digest: Sha256Digest;
};

const text = { type: 'string', minLength: 1, maxLength: 200 }; const time = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$' }; const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' }; const count = { type: 'integer', minimum: 0 };
const object = (properties: Record<string, unknown>, optional: readonly string[] = []): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties).filter((k) => !optional.includes(k)), properties });
const environment = { enum: ['development', 'preview', 'staging', 'production', 'shared'] satisfies Environment[] };
const resource = { alias: text, kind: { enum: RESOURCE_KINDS }, environment, account: text };
const measured = { oneOf: [object({ state: { const: 'observed' }, value: { type: 'number' } }), object({ state: { const: 'unknown' }, reason: { enum: UNKNOWN_REASONS }, lowerBound: { type: ['number', 'null'] } })] };
const record = (version: string, optional: readonly string[]): object => object({
  schemaVersion: { const: version }, id: { type: 'string', pattern: '^obs_[0-9a-f]{32}$' }, signal: text, metric: text, resource: object(resource, optional), labels: { type: 'object', maxProperties: 20, additionalProperties: text }, window: object({ from: time, to: time }), value: measured,
  unit: text, aggregate: { enum: ['sum', 'max_of_buckets', 'latest'] }, series: { type: 'array', maxItems: 10_000, items: object({ at: time, value: measured }) },
  sampling: { oneOf: [object({ state: { enum: ['unsampled', 'unknown'] } }), object({ state: { const: 'sampled' }, interval: { type: 'number', minimum: 1 } })] },
  completeness: object({ state: { enum: ['complete', 'partial', 'unknown'] }, expectedBuckets: { type: ['integer', 'null'], minimum: 0 }, seenBuckets: { type: ['integer', 'null'], minimum: 0 } }), attribution: { oneOf: [object({ state: { const: 'direct' } }), object({ state: { const: 'shared' }, across: text })] },
  provenance: object({ template: text, dataset: text, requestDigest: digest, responseDigest: { oneOf: [digest, { type: 'null' }] }, requests: count, verification: { const: 'mock-only' }, documentation: { type: 'string', maxLength: 500 } }),
  freshness: object({ readAt: time, windowEnd: time, staleAt: time }), caveats: { type: 'array', maxItems: 50, items: text },
});
const problems = { current: compileSchema(record(OBSERVATION_SCHEMA, [])), environment: compileSchema(record(ENVIRONMENT_OBSERVATION_SCHEMA, [])), legacy: compileSchema(record(LEGACY_OBSERVATION_SCHEMA, ['environment'])), receipt: compileSchema(object({ schemaVersion: { const: RECEIPT_SCHEMA }, scope: { type: 'array', minItems: 1, maxItems: 1_000, items: object(resource) }, records: { type: 'array', minItems: 1, maxItems: 100_000, items: digest } })) };
/** Null unless the text is exactly what `JSON.stringify` writes. A repeated key would otherwise hide one of two values. */
function exact(value: string): unknown { try { const parsed = JSON.parse(value) as unknown; return JSON.stringify(parsed) === value ? parsed : null; } catch { return null; } }
/** Digest of the canonical record, or of its stored text when it has no such form. */
function contentOf(value: unknown, original: Sha256Digest): Sha256Digest { try { return value === null ? original : digestOf(value); } catch { return original; } }
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const unique = <T>(list: Iterable<T>): T[] => [...new Set(list)];

/** Signed scopes by the record they cover. */
type Covered = Map<Sha256Digest, { receipt: Sha256Digest; scope: readonly ResourceRef[] }[]>;
function covered(receipts: readonly SignedReceipt[], keys: ReadonlyMap<string, KeyObject>): { by: Covered; invalid: Sha256Digest[] } {
  const by: Covered = new Map(); const invalid: Sha256Digest[] = [];
  for (const [name, r] of new Map(receipts.map((r) => [digestOf({ text: r.text, keyId: r.keyId, signature: r.signature }), r]))) {
    const key = keys.get(r.keyId); const statement = exact(r.text);
    if (key?.type !== 'public' || key.asymmetricKeyType !== 'ed25519' || !verify(null, Buffer.from(r.text), key, Buffer.from(r.signature, 'base64url')) || problems.receipt(statement).length > 0) { invalid.push(name); continue; }
    const { scope, records } = statement as ReceiptStatement;
    for (const d of new Set(records)) { const list = by.get(d); if (list) list.push({ receipt: name, scope }); else by.set(d, [{ receipt: name, scope }]); }
  }
  return { by, invalid };
}

/** One original, read once. `content` is the digest of the record without the order of its keys. */
type Entry = { original: Sha256Digest; id: string | null; content: string; about: Withheld['about']; reason: Exclude<WithheldReason, 'ID_CONTESTED'> | null; observation: Observation | null; alias: IdentityAlias | null };
function read(stored: string, by: Covered): Entry {
  const original = sha256(stored); const value = exact(stored); const version = (value as { schemaVersion?: unknown } | null)?.schemaVersion;
  const claimed = (value as { id?: unknown } | null)?.id; const id = typeof claimed === 'string' && claimed.length <= 200 ? claimed : null;
  const base: Entry = { original, id, content: contentOf(value, original), about: null, reason: null, observation: null, alias: null };
  const schema = version === OBSERVATION_SCHEMA ? problems.current : version === ENVIRONMENT_OBSERVATION_SCHEMA ? problems.environment : problems.legacy;
  if (schema(value).length > 0) return { ...base, reason: 'RECORD_INVALID' };
  const o = value as Observation | EnvironmentObservation | LegacyObservation;
  const expected = o.schemaVersion === OBSERVATION_SCHEMA ? observationId(o) : o.schemaVersion === ENVIRONMENT_OBSERVATION_SCHEMA ? environmentObservationId(o) : legacyObservationId(o);
  if (o.id !== expected) return { ...base, reason: 'ID_MISMATCH' };
  const about = { account: o.resource.account, resource: o.resource.alias, signal: o.signal, metric: o.metric, window: o.window,
    kind: o.schemaVersion === OBSERVATION_SCHEMA ? o.resource.kind : null,
    environment: o.schemaVersion === LEGACY_OBSERVATION_SCHEMA ? null : o.resource.environment };
  const mine: Entry = { ...base, about };
  if (o.schemaVersion === OBSERVATION_SCHEMA) return { ...mine, observation: o };
  const receipts = by.get(original); if (!receipts) return { ...mine, reason: 'RECEIPT_MISSING' };
  const { alias, account, kind, environment: stated = null } = o.resource;
  const named = unique(receipts.flatMap((r) => r.scope.filter((x) => x.alias === alias && x.account === account && x.kind === kind).map((x) => x.environment)));
  const [signed] = named; if (signed === undefined) return { ...mine, reason: 'ENVIRONMENT_MISSING' };
  if (named.length > 1) return { ...mine, reason: 'ENVIRONMENT_AMBIGUOUS' };
  if (stated !== null && stated !== signed) return { ...mine, reason: 'ENVIRONMENT_CONTRADICTED' };
  const draft = { ...o, schemaVersion: OBSERVATION_SCHEMA, resource: { alias, kind, environment: signed, account } }; const observation: Observation = { ...draft, id: observationId(draft) };
  return { ...mine, about: { ...about, kind, environment: signed }, observation, alias: { schemaVersion: ALIAS_SCHEMA, from: { schema: o.schemaVersion, id: o.id }, to: { schema: OBSERVATION_SCHEMA, id: observation.id }, original, receipts: unique(receipts.map((r) => r.receipt)).sort(compare), environment: signed, stated } };
}

/**
 * Turns stored records into evidence. Nothing is dropped: what is not in `observations` is in `withheld`, except
 * a copy, which says nothing new. A record that nobody can place is never used and never counts as zero.
 */
export function reconcile(stored: readonly string[], receipts: readonly SignedReceipt[] = [], keys: ReadonlyMap<string, KeyObject> = new Map()): Reconciled {
  const { by, invalid } = covered(receipts, keys); const entries = unique(stored).map((s) => read(s, by)).sort((a, b) => compare(a.original, b.original));
  // One identifier may have one content, whoever signed it. A record that proves nothing can still contradict.
  const contents = new Map<string, Set<string>>(); const say = (id: string | null, content: string): void => { if (id !== null) contents.set(id, (contents.get(id) ?? new Set()).add(content)); };
  for (const e of entries) {
    say(e.id, e.content);
    if (e.alias) { say(e.alias.to.id, digestOf(e.observation)); say(`${e.alias.from.id} means`, e.alias.to.id); }
  }
  const contested = (id: string | null): boolean => id !== null && ((contents.get(id)?.size ?? 0) > 1 || (contents.get(`${id} means`)?.size ?? 0) > 1);
  const used = new Set(entries.filter((e) => e.observation).map((e) => e.content));
  const observations = new Map<string, Observation>(); const aliases: IdentityAlias[] = []; const withheld: Withheld[] = [];
  for (const e of entries) {
    const reason = e.reason ?? (contested(e.id) || contested(e.alias?.to.id ?? null) ? 'ID_CONTESTED' : null);
    // The same content, written in another way, is a copy of a record that has its receipt.
    if (e.reason === 'RECEIPT_MISSING' && used.has(e.content)) continue;
    if (reason === null) { const o = e.observation as Observation; observations.set(o.id, o); }
    else withheld.push({ original: e.original, id: e.id, reason, about: e.about });
    // The mapping itself is a fact. Whoever follows it finds out that the identifier is contested.
    if (e.alias) aliases.push(e.alias);
  }
  const answer = { observations: [...observations.values()].sort((a, b) => compare(a.id, b.id)), aliases, withheld, invalidReceipts: invalid.sort(compare) };
  return { ...answer, digest: digestOf(answer) };
}

/** Refuses records that name another version. Use it wherever an answer rests on an observation. The types already ask for a version. */
export function requireCurrent(observations: readonly { schemaVersion?: string }[]): void {
  if (observations.some((o) => o.schemaVersion !== undefined && o.schemaVersion !== OBSERVATION_SCHEMA)) throw new AxalError('IDENTITY_OUTDATED', 'stored observations have to go through reconcile first');
}

/** What a stored reference such as `obs_…` means today. An old identifier with two meanings has none. */
export type Resolved = { state: 'found'; observation: Observation; through: 'same_id' | 'alias' } | { state: 'withheld'; reasons: WithheldReason[] } | { state: 'unknown' };
export function resolveId(id: string, r: Reconciled): Resolved {
  const reasons = unique(r.withheld.filter((w) => w.id === id).map((w) => w.reason)).sort(compare);
  if (reasons.length > 0) return { state: 'withheld', reasons };
  const same = r.observations.find((o) => o.id === id); if (same) return { state: 'found', observation: same, through: 'same_id' };
  // Two targets would have made the old identifier contested, so there is one at most.
  const target = r.aliases.find((a) => a.from.id === id)?.to.id; const found = r.observations.find((o) => o.id === target);
  return found ? { state: 'found', observation: found, through: 'alias' } : { state: 'unknown' };
}
