import { AxalError, assertRecord, canonicalize, decisionRefusal, deriveId, digestOf, nowUtc, sha256, type Clock, type Decision } from '#shared';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LedgerEntry } from '../intake/index.ts';
import { ACTIVATE, apart, authentic, checkAdmission, checkEvidence, checkRights, isWithdrawn, type Bundle, type Trust } from './admission.ts';
import { refuse } from './error.ts';
import { disagree } from './experience.ts';
import { assertLedger, markOf, readLedger, selectLessons, type Found, type Mark, type Query } from './lookup.ts';

/** One reviewed set of lessons, as copied to another machine. A decision approves the manifest's exact digest. */
export type GenerationManifest = {
  format: 'generation/1'; id: string; digest: string; project: string; sequence: number; createdBy: string; createdAt: string; activateAt: string;
  payload: { digest: string; bytes: number }; lessons: { id: string; digest: string }[];
  /** Every rights key the lessons rest on. A lesson that rests on another is refused. */
  sources: string[];
  /** The withdrawals already applied. The receiver must know at least these. */
  revocations: Mark;
};
export type Generation = { manifest: GenerationManifest; payload: string };
type Held = Generation & { decision: Decision };
type Pointer = { active: string; previous: string | null; sequence: number; ledger: Mark };

export function buildGeneration(bundles: readonly Bundle[], x: { project: string; sequence: number; createdBy: string; createdAt: string; activateAt: string; ledger: LedgerEntry[] }): Generation {
  const sorted = [...bundles].sort((a, b) => (a.lesson.id < b.lesson.id ? -1 : 1)), payload = sorted.map((b) => `${canonicalize(b)}\n`).join('');
  const body = {
    format: 'generation/1' as const, project: x.project, sequence: x.sequence, createdBy: x.createdBy, createdAt: x.createdAt, activateAt: x.activateAt,
    payload: { digest: sha256(payload), bytes: Buffer.byteLength(payload) }, lessons: sorted.map((b) => ({ id: b.lesson.id, digest: b.lesson.digest })),
    sources: [...new Set(sorted.flatMap((b) => b.lesson.sourceKeys.map((k) => k.key)))].sort(), revocations: markOf(x.ledger),
  };
  const id = deriveId('art', body);
  return { manifest: { ...body, id, digest: digestOf({ ...body, id }) }, payload };
}

export type GenerationOptions = {
  root: string; clock: Clock; trust: Trust;
  /** Rights keys this machine may hold, set here and never taken from the sender. */
  allowedSources: readonly string[];
};

/**
 * The copy that a machine reads from. Files are written beside their target and renamed, and one small pointer
 * says which generation is active, so a crash leaves the old one or the new one and never a mixture.
 */
export class GenerationStore {
  readonly #o: GenerationOptions;
  constructor(options: GenerationOptions) { this.#o = options; mkdirSync(options.root, { recursive: true, mode: 0o700 }); }

  /** Checks everything, then switches. Any refusal leaves the active generation as it was. */
  activate(g: Generation, decision: Decision, read: () => LedgerEntry[]): void {
    const p = this.#pointer(), ledger = this.#ledger(read, p);
    this.#verify(g, ledger);
    this.#approve(g.manifest, decision);
    if (p && g.manifest.sequence <= p.sequence) refuse('GENERATION_OLDER', 'a newer generation is or was active: use rollback');
    this.#write(`${g.manifest.id}.json`, canonicalize({ ...g, decision }));
    this.#switch({ active: g.manifest.id, previous: p?.active || null, sequence: g.manifest.sequence, ledger: markOf(ledger) });
  }
  /** Returns to a generation already held here, under today's withdrawals. It needs a new decision. */
  rollback(id: string, decision: Decision, read: () => LedgerEntry[]): void {
    const p = this.#pointer() ?? refuse('GENERATION_INVALID', 'no generation is active'), ledger = this.#ledger(read, p), g = this.#load(id);
    this.#verify(g, ledger);
    this.#approve(g.manifest, decision);
    this.#write(`${id}.json`, canonicalize({ ...g, decision }));
    // What was just left is not a fallback: only a person's new decision may bring it back.
    // The sequence stays, so the one just left cannot be activated again by accident.
    this.#switch({ active: id, previous: p.active === id ? p.previous : null, sequence: p.sequence, ledger: markOf(ledger) });
  }

  /**
   * Reads the active generation. If its file is damaged, the one before it is used, provided it still passes
   * every check. If neither does, nothing is served.
   */
  lookup(q: Omit<Query, 'now'>): { status: 'ok' | 'previous' | 'stopped'; generation: string | null; lessons: Found[] } {
    const stopped = { status: 'stopped' as const, generation: null, lessons: [] };
    let p: Pointer | null, ledger: LedgerEntry[];
    try { p = this.#pointer(); if (!p) return stopped; ledger = this.#ledger(q.ledger, p); } catch { return stopped; }
    for (const [id, status] of [[p.active, 'ok'], [p.previous, 'previous']] as const) {
      if (!id) continue;
      try {
        const g = this.#load(id);
        // The approval is read again, so withdrawing it stops the generation. Its expiry limits when it may be used.
        this.#approve(g.manifest, g.decision, 'then');
        // An active generation may hold a source withdrawn since. The read gate hides those lessons. A fallback may not.
        const bundles = this.#verify(g, ledger, { withdrawn: status === 'ok' ? 'hide' : 'refuse' });
        return { status, generation: id, lessons: selectLessons(bundles, { ...q, now: nowUtc(this.#o.clock) }, this.#o.trust, p.ledger) };
      } catch (e) { if (e instanceof AxalError && e.code.startsWith('REVOCATIONS_')) return stopped; }
    }
    return stopped;
  }
  /** Records withdrawals this machine has learned of, and deletes held generations that contain them. */
  purge(read: () => LedgerEntry[]): { removed: string[]; active: string | null } {
    const p = this.#pointer();
    // Left by a crash while writing. Nothing reads them, but they can hold text.
    for (const f of readdirSync(this.#o.root)) if (f.endsWith('.partial')) rmSync(join(this.#o.root, f), { force: true });
    const ledger = this.#ledger(read, p), removed: string[] = [];
    // Only a withdrawal deletes. A file refused for another reason, such as an unreachable identity check, is kept and not served.
    for (const id of readdirSync(this.#o.root).filter((f) => /^art_[0-9a-f]{32}\.json$/.test(f)).map((f) => f.slice(0, -5)).sort()) {
      try { if (this.#load(id).payload.split('\n').filter(Boolean).some((line) => { const b = JSON.parse(line) as Bundle; return isWithdrawn(b.lesson, b.records, ledger); })) removed.push(id); } catch { removed.push(id); /* It cannot be shown to be free of withdrawn text, and it could never be served. */ }
    }
    const safe = (id: string | null) => (id && !removed.includes(id) ? id : null), previous = safe(p?.previous ?? null), active = safe(p?.active ?? null) ?? previous;
    // The pointer moves first. A crash in between leaves an unreferenced file, not a served one.
    if (p) this.#switch({ active: active ?? '', previous: active === previous ? null : previous, sequence: p.sequence, ledger: markOf(ledger) });
    for (const id of removed) rmSync(join(this.#o.root, `${id}.json`), { force: true });
    return { removed, active };
  }

  #ledger(read: () => LedgerEntry[], p: Pointer | null): LedgerEntry[] { const l = readLedger(read); assertLedger(l, p?.ledger ?? { seq: 0, digest: 'genesis' }); return l; }

  #verify(g: Generation, ledger: LedgerEntry[], o: { withdrawn: 'refuse' | 'hide' } = { withdrawn: 'refuse' }): Bundle[] {
    const m = g.manifest, { digest, ...rest } = m, { id, ...body } = rest, t = this.#o.trust;
    if (m.format !== 'generation/1' || digest !== digestOf(rest) || id !== deriveId('art', body) || m.project !== t.project) refuse('GENERATION_INVALID', 'the manifest does not match its digest or belongs to another project');
    if (Buffer.byteLength(g.payload) !== m.payload.bytes || sha256(g.payload) !== m.payload.digest) refuse('GENERATION_INCOMPLETE', 'the payload is partial or changed');
    const now = nowUtc(this.#o.clock);
    if (now < m.activateAt) refuse('GENERATION_NOT_ACTIVE_YET', 'the generation is not due yet');
    // The receiver must already know every withdrawal the sender had applied.
    assertLedger(ledger, m.revocations);
    const allowed = new Set(this.#o.allowedSources);
    if (m.sources.some((s) => !allowed.has(s))) refuse('GENERATION_SOURCE_NOT_ALLOWED', 'the generation rests on a source that this machine may not hold');
    const bundles = g.payload.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Bundle);
    if (bundles.length !== m.lessons.length || bundles.some((b, i) => b.lesson.id !== m.lessons[i]!.id || b.lesson.digest !== m.lessons[i]!.digest)) refuse('GENERATION_INCOMPLETE', 'the lessons are not those in the manifest');
    for (const b of bundles) {
      checkEvidence(b.lesson, b.records, t.project);
      if (b.lesson.sourceKeys.some((k) => !m.sources.includes(k.key))) refuse('GENERATION_SOURCE_NOT_ALLOWED', 'a lesson rests on a source missing from the manifest');
      if (o.withdrawn === 'hide') continue;
      checkAdmission(b, t, m.createdAt, b.decision.policyVersion);
      // Admission is judged as of the day it was made. Rights are judged today.
      checkRights(b.lesson, b.records, t, now);
      if (isWithdrawn(b.lesson, b.records, ledger)) refuse('SOURCE_WITHDRAWN', 'the generation contains a source withdrawn since it was made');
    }
    if (bundles.some((a, i) => bundles.slice(i + 1).some((b) => disagree(a.lesson, b.lesson)))) refuse('GENERATION_INVALID', 'the generation holds lessons that contradict each other');
    return bundles;
  }
  #approve(m: GenerationManifest, decision: Decision, as: 'now' | 'then' = 'now'): void {
    const t = this.#o.trust, d = assertRecord(decision, { project: t.project, kind: 'Decision' });
    const no = decisionRefusal(d, { subject: m, action: ACTIVATE, policyVersion: as === 'then' ? d.policyVersion : t.policyVersion, now: as === 'then' ? d.createdAt : nowUtc(this.#o.clock) });
    if (no || d.decisionType !== 'memory_admission' || d.actor.type !== 'human' || d.actor.id === m.createdBy) refuse('ADMISSION_REFUSED', 'no person has approved this generation');
    if (!authentic(t, d)) refuse('NOT_AUTHENTIC', 'the decision is not authentic or was withdrawn');
    // The builder chose what is in it. The name comes from the sender, so one that this machine does not know counts against it.
    if (!apart(t, d.actor.id, [m.createdBy])) refuse('SELF_PROMOTION', 'whoever approves the generation is not independent of whoever built it');
  }
  #load(id: string): Held {
    if (!/^art_[0-9a-f]{32}$/.test(id) || !existsSync(join(this.#o.root, `${id}.json`))) refuse('GENERATION_INVALID', 'no such generation is held here');
    let g: Held | null = null;
    try { g = JSON.parse(readFileSync(join(this.#o.root, `${id}.json`), 'utf8')) as Held; } catch { /* refused below */ }
    if (!g?.manifest || !g.decision) return refuse('GENERATION_INCOMPLETE', 'the stored generation cannot be read');
    if (g.manifest.id !== id) refuse('GENERATION_INVALID', 'the file holds another generation');
    return g;
  }
  #pointer(): Pointer | null {
    const path = join(this.#o.root, 'active.json');
    if (!existsSync(path)) return null;
    try {
      const { digest, ...p } = JSON.parse(readFileSync(path, 'utf8')) as Pointer & { digest: string };
      if (digestOf(p) === digest) return p;
    } catch { /* refused below */ }
    return refuse('MEMORY_TAMPERED', 'the active pointer is damaged');
  }
  #switch(p: Pointer): void { this.#write('active.json', canonicalize({ ...p, digest: digestOf(p) })); }
  #write(name: string, text: string): void {
    const target = join(this.#o.root, name), partial = `${target}.partial`, fd = openSync(partial, 'w', 0o600);
    try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(partial, target);
    const dir = openSync(this.#o.root, 'r');
    try { fsyncSync(dir); } finally { closeSync(dir); }
  }
}
