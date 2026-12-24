import { AxalError, canonicalize, type Database, type Migration } from '#shared';
import { bodyDigest, type Attestation, type DataClass, type PolicyEngine, type Resource } from '../../security/index.ts';
import { registrationProblem, type SignedRegistration, type ToolRefusal, type ToolRegistration } from './contract.ts';

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'registry', sql: `
  CREATE TABLE tools_registrations (id TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (id, version)) STRICT;
  CREATE TRIGGER tools_registrations_no_update BEFORE UPDATE ON tools_registrations BEGIN SELECT RAISE(ABORT, 'registrations are append-only'); END;
  CREATE TRIGGER tools_registrations_no_delete BEFORE DELETE ON tools_registrations BEGIN SELECT RAISE(ABORT, 'registrations are append-only'); END;
` }];

/** Tools that a named person signed for. A new version replaces the old one; revoking the tool id ends all versions. */
export class ToolRegistry {
  readonly #db: Database;
  readonly #engine: PolicyEngine;
  constructor(db: Database, engine: PolicyEngine) { this.#db = db; this.#engine = engine; db.migrate('tools_registry', MIGRATIONS); }

  register(signed: SignedRegistration): void {
    const { registration: r } = signed;
    const problem = registrationProblem(r);
    if (problem) throw new AxalError('REGISTRATION_INVALID', problem);
    const refusal = this.#refusal(r, signed.attestation);
    if (refusal) throw new AxalError(refusal, 'the registration is not signed by a person who may sponsor tools');
    this.#db.transaction(() => {
      const latest = this.#db.get('SELECT version, digest FROM tools_registrations WHERE id = ? ORDER BY version DESC LIMIT 1', [r.id]);
      if (latest && Number(latest['version']) === r.version && latest['digest'] === r.digest) return;
      if (latest && Number(latest['version']) >= r.version) throw new AxalError('REGISTRATION_CONFLICT', 'a changed tool needs a higher version');
      this.#db.run('INSERT INTO tools_registrations VALUES (?, ?, ?, ?)', [r.id, r.version, r.digest, canonicalize(signed)]);
      this.#engine.audit.append('tool', { verdict: 'registered', toolId: r.id, version: r.version, digest: r.digest, sponsorId: r.sponsorId });
    });
  }

  /** The current registration, checked again in full, or why it cannot be used. */
  use(toolId: string): { ok: true; registration: ToolRegistration } | { ok: false; code: ToolRefusal } {
    const row = this.#db.get('SELECT body FROM tools_registrations WHERE id = ? ORDER BY version DESC LIMIT 1', [toolId]);
    if (!row) return { ok: false, code: 'TOOL_UNKNOWN' };
    if (this.#engine.isRevoked('tool', toolId)) return { ok: false, code: 'TOOL_REVOKED' };
    const { registration, attestation } = JSON.parse(String(row['body'])) as SignedRegistration;
    const refusal = registrationProblem(registration) ? 'REGISTRATION_INVALID' : this.#refusal(registration, attestation);
    return refusal ? { ok: false, code: refusal } : { ok: true, registration };
  }

  /** For the policy engine's `classify`: a tool holds what its sponsor registered. */
  classify(resource: Resource): DataClass | null {
    if (resource.type !== 'tool') return null;
    const found = this.use(resource.id);
    return found.ok ? found.registration.dataClass : null;
  }

  #refusal(r: ToolRegistration, attestation: Attestation): 'REGISTRATION_FORGED' | 'SPONSOR_NOT_ALLOWED' | null {
    if (r.digest !== bodyDigest(r) || this.#engine.signatureRefusal(attestation, { purpose: 'tool_registration', digest: r.digest, principalId: r.sponsorId })) return 'REGISTRATION_FORGED';
    return this.#engine.mayDecide(r.sponsorId, 'tool.register') ? null : 'SPONSOR_NOT_ALLOWED';
  }
}
