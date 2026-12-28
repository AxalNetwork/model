/** Stored observations of both versions, with synthetic receipts. The key is made for the test and signs nothing real. */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { sha256 } from '../contracts.ts';
import { LEGACY_OBSERVATION_SCHEMA, legacyObservationId, RECEIPT_SCHEMA, type LegacyObservation, type Observation, type ReceiptStatement, type SignedReceipt } from '../observations/index.ts';

export const KEY_ID = 'synthetic-host-1';
export const { publicKey, privateKey } = generateKeyPairSync('ed25519');
export const KEYS: ReadonlyMap<string, KeyObject> = new Map([[KEY_ID, publicKey]]);
export const textOf = (o: Observation | LegacyObservation): string => JSON.stringify(o);
/** The record that version 1 would have stored. With `silent` it does not name its environment. */
export function legacyOf(o: Observation, silent = false): LegacyObservation {
  const { schemaVersion, id, ...rest } = o; const { environment, ...resource } = o.resource;
  const draft = { ...rest, resource: silent ? resource : o.resource }; return { schemaVersion: LEGACY_OBSERVATION_SCHEMA, id: legacyObservationId(draft), ...draft };
}
export function receipt(scope: ReceiptStatement['scope'], records: readonly string[], key: KeyObject = privateKey, keyId = KEY_ID): SignedReceipt {
  const text = JSON.stringify({ schemaVersion: RECEIPT_SCHEMA, scope, records: records.map((r) => sha256(r)) } satisfies ReceiptStatement);
  return { text, keyId, signature: sign(null, Buffer.from(text), key).toString('base64url') };
}
