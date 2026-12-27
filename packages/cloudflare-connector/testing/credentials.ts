import { createPublicKey, type KeyObject } from 'node:crypto';
import { toUtc } from '../contracts.ts';
import { JURISDICTIONS } from '../architecture/types.ts';
import { signManifest, type CredentialManifest, type SignedManifest } from '../security/credentials.ts';
import { syntheticKey } from '../../../security/testing.ts';
import { id32 } from './mock-cloudflare.ts';
import { READ_GROUPS, type ConnectorWorld } from './world.ts';

const HOUR = 3_600_000;
const owner = syntheticKey('connector-owner');
export const ownerKeys: ReadonlyMap<string, KeyObject> = new Map([['owner-key', createPublicKey(owner)]]);
/** A manifest for a token of the alpha account. */
export function signedManifest(w: ConnectorWorld, credentialRef: string, change: Partial<CredentialManifest> = {}, sign: { keyId?: string; key?: KeyObject } = {}): SignedManifest {
  const now = w.clock.nowMs();
  return signManifest({
    schemaVersion: '2.0.0', kind: 'CloudflareCredentialManifest', credentialRef, project: 'project-a', environment: 'production', revision: 1, secretRef: 'alpha-token-1', tokenType: 'account', tokenId: id32('token', '1'), accountId: w.alpha.id,
    zones: w.alpha.zones.map((z) => String(z['id'])), r2Jurisdictions: [...JURISDICTIONS], permissionGroups: [...READ_GROUPS], rateGroup: 'alpha-account', issuedAt: toUtc(now - HOUR), expiresAt: toUtc(now + 24 * HOUR), ...change,
  }, sign.keyId ?? 'owner-key', sign.key ?? owner);
}
