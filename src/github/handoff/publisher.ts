import { AxalError, digestOf, nowUtc, parseUtc, type Clock, type Database, type Migration } from '#shared';
import type { PolicyEngine, SignedRequest } from '../../../security/index.ts';
import { processIdentity } from '../../sandbox/index.ts';
import { refuse, type DraftPort, type HandoffBundle, type HandoffConfig, type HandoffFailure, type HandoffPacket, type HandoffRefusal, type ProductReader, type ProductState } from './contract.ts';
import { assertAdmissible, assertReadable, rulesDigestOf } from './live.ts';
import { buildPacket, renderBody, renderTitle, verifyBundle, type PacketDraft } from './packet.ts';

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'handoffs', sql: `
  CREATE TABLE handoff_drafts (
    key TEXT PRIMARY KEY, packet_id TEXT NOT NULL, packet_digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('sending', 'unknown', 'done')), draft_id TEXT
  ) STRICT;
` }, { id: 2, name: 'who is sending a draft', sql: `
  ALTER TABLE handoff_drafts ADD COLUMN claim TEXT;
  ALTER TABLE handoff_drafts ADD COLUMN owner TEXT;
` }, { id: 3, name: 'which draft repairs main', sql: `
  ALTER TABLE handoff_drafts ADD COLUMN repair_branch TEXT;
  ALTER TABLE handoff_drafts ADD COLUMN settled_at TEXT;
` }];
export type HandoffOptions = { db: Database; clock: Clock; engine: PolicyEngine; config: HandoffConfig; reader: ProductReader; drafts: DraftPort };
export type Prepared = { ok: true; bundle: HandoffBundle; title: string; body: string } | HandoffFailure;
export type Published = { ok: true; draftId: string; replayed: boolean } | HandoffFailure;

/** Whether the process that claimed a draft still runs on this machine. After its end, or a restart, its answer can never arrive. */
function isAlive(owner: string): boolean {
  const pid = Number(owner.split(':')[1]);
  if (processIdentity(pid) !== owner) return false;
  // Without /proc the identity is only the number, so ask the system as well.
  try { process.kill(pid, 0); return true; } catch (error) { return (error as { code?: string }).code === 'EPERM'; }
}

/** One draft for one issue, whatever its content. Two packets can never open two pull requests for it. */
const keyOf = (repository: string, issue: number): string => digestOf(['handoff', repository, issue]);
const validDraftId = (id: unknown): id is string => typeof id === 'string' && /^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(id);

/**
 * Prepares packets, and lets a separate publisher turn one into one draft after a person approved exactly
 * that packet. This repository has only a mock `DraftPort`. Nothing here can merge, queue or deploy.
 */
export class HandoffDesk {
  readonly #o: HandoffOptions;
  readonly #db: Database;
  constructor(options: HandoffOptions) { this.#o = options; this.#db = options.db; this.#db.migrate('github_handoff', MIGRATIONS); }

  /** Digest of the rules that apply now. The caller puts it into the packet. */
  async rules(issue: number): Promise<{ digest: string; main: ProductState['main'] }> {
    const state = await this.#readProduct(issue);
    assertReadable(state, this.#o.config, this.#o.clock);
    return { digest: rulesDigestOf(state.rules), main: state.main };
  }

  /** A dry run of everything that publishing will check. It writes nothing outside this system. */
  async prepare(call: { signed: SignedRequest; draft: PacketDraft; evidence: Pick<HandoffBundle, 'receipts' | 'judgment' | 'review'> }): Promise<Prepared> {
    let id: string | null = null;
    try {
      const { signed, draft, evidence } = structuredClone(call);
      const bundle = buildPacket(draft, evidence, this.#o);
      id = bundle.packet.id;
      verifyBundle(bundle, this.#o);
      const receipt = this.#authorize(signed, bundle, 'handoff.prepare');
      const state = await this.#readProduct(bundle.packet.issue);
      verifyBundle(bundle, this.#o);
      this.#requireAuthority(receipt);
      assertAdmissible(bundle.packet, state, this.#o.config, this.#o.clock);
      this.#onlyRepair(bundle.packet, state);
      this.#audit('prepared', id, null, bundle.packet.digest);
      return { ok: true, bundle, title: renderTitle(bundle.packet), body: renderBody(bundle.packet) };
    } catch (error) { return this.#failed(error, id); }
  }

  /** Repeating it returns the first draft. Every check runs again each time, and the approval is checked last. */
  async publish(call: { signed: SignedRequest; bundle: HandoffBundle }): Promise<Published> {
    // A private copy, so the caller cannot change the packet while this waits.
    let bundle: HandoffBundle | null = null;
    let id: string | null = null;
    try {
      bundle = structuredClone(call.bundle);
      const signed = structuredClone(call.signed);
      verifyBundle(bundle, this.#o);
      const { packet } = bundle;
      id = packet.id;
      const key = keyOf(packet.repository, packet.issue);
      const receipt = this.#authorize(signed, bundle, 'handoff.publish_mock');
      const state = await this.#readProduct(packet.issue);
      verifyBundle(bundle, this.#o);
      this.#requireAuthority(receipt);

      const earlier = this.#db.get('SELECT * FROM handoff_drafts WHERE key = ?', [key]);
      if (earlier) {
        if (earlier['packet_digest'] !== packet.digest) refuse('DUPLICATE_HANDOFF', 'this issue was handed over with another packet');
        if (earlier['state'] === 'sending') refuse('HANDOFF_IN_FLIGHT', 'this packet is being published, or that was interrupted');
        if (earlier['state'] === 'unknown') refuse('RECONCILIATION_REQUIRED', 'an earlier attempt may have created the draft');
        this.#audit('replayed', id, null, packet.digest);
        return { ok: true, draftId: String(earlier['draft_id']), replayed: true };
      }
      assertAdmissible(packet, state, this.#o.config, this.#o.clock);
      // From here to the call nothing waits, so nothing can change in between inside this process.
      // The id of this one request marks the claim. Whoever settles it later settles exactly this claim and no newer one.
      const claim = signed.request.id;
      const claimed = this.#db.transaction(() => {
        this.#onlyRepair(packet, state);
        this.#requireAuthority(receipt);
        return this.#db.run("INSERT INTO handoff_drafts (key, packet_id, packet_digest, state, claim, owner, repair_branch) VALUES (?, ?, ?, 'sending', ?, ?, ?) ON CONFLICT DO NOTHING", [key, packet.id, packet.digest, claim, processIdentity(), packet.purpose === 'main_repair' ? packet.branch : null]).changes === 1;
      });
      if (!claimed) refuse('HANDOFF_IN_FLIGHT', 'another process just claimed this issue');
      try {
        const { draftId } = await this.#o.drafts.createDraft({ idempotencyKey: key, repository: packet.repository, branch: packet.branch, base: packet.base, patchDigest: packet.patch.digest, title: renderTitle(packet), body: renderBody(packet) });
        if (!validDraftId(draftId) || !this.#done(key, claim, draftId)) throw new Error('the draft was not confirmed');
        this.#audit('published', id, null, packet.digest);
        return { ok: true, draftId, replayed: false };
      } catch {
        // No answer proves that nothing was created, so the packet is held until somebody looks.
        this.#db.run("UPDATE handoff_drafts SET state = 'unknown' WHERE key = ? AND claim = ? AND state = 'sending'", [key, claim]);
        return refuse('PUBLISHER_FAILED', 'the publisher did not confirm the draft');
      }
    } catch (error) { return this.#failed(error, id); }
  }

  /**
   * After a crash or an unclear answer: looks for the draft instead of creating it again. While the process that sends
   * the draft is alive, the answer is still on its way, so nobody else may settle it.
   */
  async reconcile(issue: number): Promise<{ state: 'done'; draftId: string } | { state: 'not_created' | 'nothing_open' | 'unknown' }> {
    const key = keyOf(this.#o.config.repository, issue);
    const row = this.#db.get("SELECT packet_id, claim, owner, state FROM handoff_drafts WHERE key = ? AND state <> 'done'", [key]);
    if (!row) return { state: 'nothing_open' };
    if (row['state'] === 'sending' && isAlive(String(row['owner']))) return { state: 'unknown' };
    const claim = row['claim'] === null ? null : String(row['claim']);
    let found: { draftId: string } | null;
    try { found = await this.#o.drafts.find(key); } catch { return { state: 'unknown' }; }
    if (found !== null && !validDraftId(found?.draftId)) return { state: 'unknown' };
    // Somebody else may have settled it while we looked, and the issue may be claimed again. Then this answer is too old.
    const settled = found ? this.#done(key, claim, found.draftId) : this.#db.run("DELETE FROM handoff_drafts WHERE key = ? AND claim IS ? AND state <> 'done'", [key, claim]).changes === 1;
    if (!settled) return { state: 'unknown' };
    this.#audit(found ? 'reconciled' : 'released', String(row['packet_id']), null, null);
    return found ? { state: 'done', draftId: found.draftId } : { state: 'not_created' };
  }

  #done(key: string, claim: string | null, draftId: string): boolean { return this.#db.run("UPDATE handoff_drafts SET state = 'done', draft_id = ?, settled_at = ? WHERE key = ? AND claim IS ? AND state <> 'done'", [draftId, nowUtc(this.#o.clock), key, claim]).changes === 1; }

  /**
   * One repair of main at a time, and our own drafts count. Their branches look like those of any other change, so only this
   * table knows them. The product state may not show a draft that is newer than `maxStateAgeMs`, so such a draft counts as open.
   */
  #onlyRepair(packet: HandoffPacket, state: ProductState): void {
    if (packet.purpose !== 'main_repair') return;
    const others = this.#db.all('SELECT state, repair_branch, settled_at FROM handoff_drafts WHERE repair_branch IS NOT NULL AND key <> ?', [keyOf(packet.repository, packet.issue)]);
    if (others.some((r) => r['state'] !== 'done' || parseUtc(String(r['settled_at'])) + this.#o.config.maxStateAgeMs >= parseUtc(state.readAt) || state.pulls.some((p) => p.state === 'open' && p.headRef === r['repair_branch']))) refuse('REPAIR_EXISTS', 'this system already made the one allowed repair');
  }

  #authorize(signed: SignedRequest, { packet }: HandoffBundle, capability: string): string {
    const q = signed.request;
    if (q.capability !== capability || q.resource.type !== 'artifact' || q.resource.id !== packet.id || q.repository !== packet.repository || q.taskId !== packet.taskId || q.sourceSha !== packet.sourceSha
      || (capability === 'handoff.publish_mock' && (q.approval?.subjectId !== packet.id || q.approval.subjectDigest !== packet.digest))) refuse('REQUEST_MISMATCH', 'the signed request is for another packet');
    const verdict = this.#o.engine.authorize(signed);
    if (!verdict.allowed) throw new AxalError(verdict.code, 'the policy denied this handoff');
    return verdict.receipt.entry.digest;
  }
  #requireAuthority(receipt: string): void {
    const denial = this.#o.engine.recheck(receipt);
    if (denial) throw new AxalError(denial, 'the authority ended');
  }
  async #readProduct(issue: number): Promise<ProductState> {
    try { return await this.#o.reader.read(this.#o.config.repository, issue); }
    catch { return refuse('STATE_UNAVAILABLE', 'the product state could not be read'); }
  }
  #audit(verdict: string, packetId: string | null, code: string | null, packetDigest: string | null): void { this.#o.engine.audit.append('handoff', { verdict, code, packetId, packetDigest }); }
  #failed(error: unknown, id: string | null): HandoffFailure {
    const code = (error instanceof AxalError ? error.code : 'STATE_UNAVAILABLE') as HandoffRefusal;
    this.#audit('refused', id, code, null);
    return { ok: false, code, message: error instanceof AxalError ? error.message : 'the handoff could not be checked' };
  }
}
