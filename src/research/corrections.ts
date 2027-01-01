import { AxalError, compileSchema, digestOf, nowUtc, openDatabase, parseUtc, type Clock, type Database } from '#shared';
import { isRevoked, privateFile } from '../intake/index.ts';
import { verifiedWithdrawal, type Citation, type WithdrawalAuthority } from '../retrieval/index.ts';

export type Dependency =
  | { kind: 'source'; id: string; revision: string; digest: string; locator: string }
  | { kind: 'formula' | 'model' | 'policy'; id: string; revision: string; digest: string };
type Target = Exclude<Dependency, { kind: 'source' }>
  | (Omit<Extract<Dependency, { kind: 'source' }>, 'locator'> & { locator?: string });
export type Deliverable = {
  id: string; artifact: string; author: string; asOf: string; lineage: 'complete' | 'partial'; dependencies: Dependency[];
  replaces?: string;
};
type Change = { kind: 'correction' | 'supersession' | 'withdrawal'; target: Target; effective: string };
export type CorrectionNotice = { id: string; seq: number; previous: string; actor: string }
  & (Change | { kind: 'reversal'; reverses: string });
export type CorrectionHead = { seq: number; digest: string };
type State = 'draft' | 'reviewed' | 'released' | 'needs-review' | 'withdrawn' | 'superseded';
type Impact = { id: string; reason: 'needs-review' | 'withdrawn' | 'valid-as-of' | 'unknown-lineage' };
type Action = 'stage' | 'review' | 'record-release' | 'import-history' | 'notice' | 'report' | 'read';
export type CorrectionTrust = {
  project: string;
  // Both authority providers must come from outside any restored queue or retrieval snapshot.
  checkpoint(): CorrectionHead;
  withdrawal(): WithdrawalAuthority;
  approve(action: Action, project: string, actor: string, digest: string): boolean;
  independent(reviewer: string, author: string): boolean;
  usable(project: string, actor: string, dep: Dependency, now: string): boolean;
};

const ID = /^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,191}$/;
const OPAQUE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
const HASH = /^sha256:[0-9a-f]{64}$/;
export const INITIAL_CORRECTION_HEAD: CorrectionHead = Object.freeze({ seq: 0, digest: digestOf('correction-queue/1') });

export function correctionDigest(project: string, notice: CorrectionNotice): string {
  return digestOf({ version: 1, project, notice });
}

export function citationDependency(c: Citation): Dependency {
  return { kind: 'source', id: c.rightsKey, revision: c.revision, digest: c.fileDigest, locator: digestOf([c.sourceId, c.locator]) };
}

const refuse = (message: string): never => { throw new AxalError('NOT_AUTHORIZED', message); };
const time = (value: string): number => parseUtc(value);
const sameHead = (a: CorrectionHead, b: CorrectionHead) => a.seq === b.seq && a.digest === b.digest;
const pattern = (value: RegExp) => ({ type: 'string', pattern: value.source });
const opaque = pattern(OPAQUE), hash = pattern(HASH), identity = pattern(ID);
const object = (properties: Record<string, object>, optional: string[] = []) => ({
  type: 'object', properties, required: Object.keys(properties).filter((key) => !optional.includes(key)), additionalProperties: false,
});
const lineage = { id: identity, revision: identity, digest: hash };
const sourceLineage = { ...lineage, kind: { const: 'source' }, locator: hash };
const otherLineage = object({ ...lineage, kind: { enum: ['formula', 'model', 'policy'] } });
const timestamp = { type: 'string', maxLength: 24 };
const itemIssues = compileSchema(object({
  id: opaque, artifact: hash, author: opaque, asOf: timestamp, lineage: { enum: ['complete', 'partial'] },
  dependencies: { type: 'array', maxItems: 200, items: { oneOf: [object(sourceLineage), otherLineage] } }, replaces: opaque,
}, ['replaces']));
const noticeFields = { id: opaque, seq: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, previous: hash, actor: opaque };
const noticeIssues = compileSchema({ oneOf: [
  object({ ...noticeFields, kind: { enum: ['correction', 'withdrawal', 'supersession'] },
    effective: timestamp, target: { oneOf: [object(sourceLineage, ['locator']), otherLineage] } }),
  object({ ...noticeFields, kind: { const: 'reversal' }, reverses: opaque }),
] });

function matches(target: Target, dep: Dependency): boolean {
  return target.kind === dep.kind && target.id === dep.id && target.revision === dep.revision && target.digest === dep.digest
    && (target.kind !== 'source' || target.locator === undefined || (dep.kind === 'source' && target.locator === dep.locator));
}

const dependencyKey = ({ kind, id, revision, digest }: Target) => digestOf([kind, id, revision, digest]);

const migrations = [{ id: 1, name: 'reviewed_deliverable_lineage', sql: `
  CREATE TABLE queue_scope(project TEXT PRIMARY KEY) STRICT;
  CREATE TABLE deliverable(id TEXT PRIMARY KEY, body TEXT NOT NULL, state TEXT NOT NULL, lineage TEXT NOT NULL, reviewer TEXT) STRICT;
  CREATE INDEX partial_lineage ON deliverable(id) WHERE lineage='partial';
  CREATE TABLE deliverable_dependency(dep TEXT NOT NULL, locator TEXT NOT NULL, result TEXT REFERENCES deliverable(id), PRIMARY KEY(dep,locator,result)) STRICT;
  CREATE TABLE correction(seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL) STRICT;
  CREATE TABLE impact(notice TEXT REFERENCES correction(id), result TEXT REFERENCES deliverable(id), reason TEXT NOT NULL, PRIMARY KEY(notice,result)) STRICT;
  CREATE TABLE correction_audit(seq INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, result TEXT NOT NULL, state TEXT NOT NULL, reference TEXT NOT NULL) STRICT;
` }] as const;

/** Local evidence and review records. An artifact digest records what was reviewed and is never a delivery capability. */
export class CorrectionQueue {
  #db: Database;
  readonly #project: string;
  readonly #clock: Clock;
  readonly #trust: CorrectionTrust;

  constructor(path: string, clock: Clock, trust: CorrectionTrust) {
    this.#clock = clock;
    this.#trust = trust;
    this.#project = trust.project;
    if (typeof this.#project !== 'string' || !OPAQUE.test(this.#project)) refuse('invalid correction project');
    this.#db = openDatabase(path === ':memory:' ? path : privateFile(path, { create: true }), { clock });
    try {
      this.#db.migrate('correction_queue', migrations);
      this.#db.transaction(() => {
        this.#db.run('INSERT INTO queue_scope SELECT ? WHERE NOT EXISTS (SELECT 1 FROM queue_scope)', [this.#project]);
        if (this.#db.get('SELECT project FROM queue_scope')?.['project'] !== this.#project) refuse('correction queue belongs to another project');
      });
    } catch (error) { this.#db.close(); throw error; }
  }

  close(): void { this.#db.close(); }

  #allow(action: Action, actor: string, digest: string): void {
    if (typeof actor !== 'string' || !OPAQUE.test(actor) || this.#trust.approve(action, this.#project, actor, digest) !== true) refuse('correction action is not authorized');
  }

  #head(): CorrectionHead {
    const row = this.#db.get('SELECT seq,digest FROM correction ORDER BY seq DESC LIMIT 1');
    return row ? { seq: Number(row['seq']), digest: String(row['digest']) } : INITIAL_CORRECTION_HEAD;
  }

  #standing(): void {
    verifiedWithdrawal(this.#trust.withdrawal());
    if (!sameHead(this.#head(), this.#trust.checkpoint())) refuse('correction queue is behind current authority');
  }

  #record(id: string): { body: Deliverable; state: State; reviewer: string | null } | undefined {
    const row = this.#db.get('SELECT body,state,reviewer FROM deliverable WHERE id=?', [id]);
    return row && { body: JSON.parse(String(row['body'])) as Deliverable, state: row['state'] as State, reviewer: row['reviewer'] as string | null };
  }

  #usable(item: Deliverable, actor: string, replay = false): boolean {
    const authority = this.#trust.withdrawal(), ledger = verifiedWithdrawal(authority);
    const now = nowUtc(this.#clock);
    if (item.lineage !== 'complete' || !item.dependencies.length) return false;
    const valid = item.dependencies.every((dep) => this.#trust.usable(this.#project, actor, structuredClone(dep), now) === true
      && (dep.kind !== 'source' || !isRevoked(ledger, { sourceKey: dep.id, contentDigest: dep.digest, use: 'retrieval' })));
    return valid && sameHead(authority.head, this.#trust.withdrawal().head) && (replay || sameHead(this.#head(), this.#trust.checkpoint()));
  }

  #audit(actor: string, id: string, state: State, reference: string): void {
    this.#db.run('INSERT INTO correction_audit(at,actor,result,state,reference) VALUES (?,?,?,?,?)', [nowUtc(this.#clock), actor, id, state, reference]);
  }

  #transition(id: string, state: State, actor: string, reference: string, reviewer: string | null = null): void {
    this.#db.run('UPDATE deliverable SET state=?,reviewer=? WHERE id=?', [state, reviewer, id]);
    this.#audit(actor, id, state, reference);
  }

  #insert(input: Deliverable, actor: string, action: 'stage' | 'import-history'): void {
    const item = structuredClone(input);
    if (itemIssues(item).length || time(item.asOf) > time(nowUtc(this.#clock))
      || (item.lineage === 'complete' && !item.dependencies.length) || item.replaces === item.id) refuse('invalid deliverable lineage');
    this.#db.transaction(() => {
      this.#standing();
      this.#allow(action, actor, digestOf(item));
      if (action === 'stage' && actor !== item.author) refuse('only the author can stage this draft');
      // Imported history is always held for review, even if somebody marks its lineage complete.
      const state = action === 'stage' ? 'draft' : 'needs-review';
      this.#db.run('INSERT INTO deliverable(id,body,state,lineage) VALUES (?,?,?,?)', [item.id, JSON.stringify(item), state, item.lineage]);
      for (const dep of item.dependencies) {
        this.#db.run('INSERT OR IGNORE INTO deliverable_dependency VALUES (?,?,?)', [dependencyKey(dep), dep.kind === 'source' ? dep.locator : '', item.id]);
      }
      this.#audit(actor, item.id, state, action);
      this.#standing();
    });
  }

  stage(item: Deliverable): void { this.#insert(item, item.author, 'stage'); }

  importHistory(item: Deliverable, operator: string): void { this.#insert(item, operator, 'import-history'); }

  #activeChanges(): Change[] {
    const reversed = new Set<string>(), active: Change[] = [];
    for (const row of this.#db.rows('SELECT body FROM correction ORDER BY seq DESC')) {
      const notice = JSON.parse(String(row['body'])) as CorrectionNotice;
      if (notice.kind === 'reversal') reversed.add(notice.reverses);
      else if (!reversed.has(notice.id)) active.push(notice);
    }
    return active;
  }

  #eligible(item: Deliverable, actor: string): boolean {
    if (!this.#usable(item, actor)) return false;
    return !this.#activeChanges().some((change) => item.dependencies.some((dep) => matches(change.target, dep))
      && (change.kind !== 'supersession' || time(item.asOf) >= time(change.effective)));
  }

  review(id: string, reviewer: string): void {
    this.#db.transaction(() => {
      this.#standing();
      const record = this.#record(id);
      if (!record || !['draft', 'needs-review'].includes(record.state)) throw new AxalError('NOT_AUTHORIZED', 'draft is not reviewable');
      this.#allow('review', reviewer, digestOf(record.body));
      if (reviewer === record.body.author || this.#trust.independent(reviewer, record.body.author) !== true || !this.#eligible(record.body, reviewer)) {
        refuse('fresh rights and independent review are required');
      }
      this.#transition(id, 'reviewed', reviewer, record.body.artifact, reviewer);
    });
  }

  recordRelease(id: string, operator: string): void {
    this.#db.transaction(() => {
      this.#standing();
      const record = this.#record(id);
      if (!record || record.state !== 'reviewed' || !record.reviewer) throw new AxalError('NOT_AUTHORIZED', 'deliverable is not reviewed');
      const item = record.body;
      this.#allow('record-release', operator, digestOf(item));
      this.#allow('review', record.reviewer, digestOf(item));
      if (this.#trust.independent(record.reviewer, item.author) !== true || !this.#eligible(item, record.reviewer) || !this.#eligible(item, operator)) {
        refuse('release requires current review and rights');
      }
      if (item.replaces) {
        const previous = this.#record(item.replaces);
        if (!previous || !['needs-review', 'withdrawn', 'released'].includes(previous.state)) throw new AxalError('NOT_AUTHORIZED', 'replacement has no eligible original');
        // A withdrawal is permanent even when a separately reviewed replacement exists.
        if (previous.state !== 'withdrawn') this.#transition(item.replaces, 'superseded', operator, id);
        else this.#audit(operator, item.replaces, 'withdrawn', id);
      }
      this.#transition(id, 'released', operator, item.artifact, record.reviewer);
    });
  }

  current(id: string, actor: string): Pick<Deliverable, 'id' | 'artifact' | 'asOf'> | null {
    return this.#db.transaction(() => {
      this.#standing();
      this.#allow('read', actor, digestOf(id));
      const record = this.#record(id);
      if (!record || record.state !== 'released' || !this.#eligible(record.body, actor)) return null;
      const { artifact, asOf } = record.body;
      return { id, artifact, asOf };
    });
  }

  apply(input: CorrectionNotice): void {
    const notice = structuredClone(input);
    if (noticeIssues(notice).length) refuse('invalid correction notice');
    if (notice.kind !== 'reversal') time(notice.effective);
    const digest = correctionDigest(this.#project, notice);
    this.#db.transaction(() => {
      verifiedWithdrawal(this.#trust.withdrawal());
      this.#allow('notice', notice.actor, digest);
      const old = this.#db.get('SELECT digest FROM correction WHERE id=?', [notice.id]);
      if (old) {
        if (old['digest'] !== digest) refuse('conflicting correction notice');
        return;
      }
      const head = this.#head(), expected = this.#trust.checkpoint();
      if (notice.seq !== head.seq + 1 || notice.previous !== head.digest || notice.seq > expected.seq
        || (notice.seq === expected.seq && digest !== expected.digest)) refuse('out-of-order correction notice');
      this.#db.run('INSERT INTO correction VALUES (?,?,?,?)', [notice.seq, notice.id, digest, JSON.stringify(notice)]);
      if (notice.kind === 'reversal') {
        const prior = this.#db.get('SELECT body FROM correction WHERE id=? AND seq<?', [notice.reverses, notice.seq]);
        if (!prior || (JSON.parse(String(prior['body'])) as CorrectionNotice).kind !== 'correction') refuse('only an earlier correction can be reversed');
        for (const row of this.#db.all("SELECT result FROM impact WHERE notice=? AND reason='needs-review'", [notice.reverses])) {
          const id = String(row['result']);
          if (this.#record(id)?.state === 'needs-review') this.#saveImpact(notice, id, 'needs-review');
        }
        return;
      }
      const locator = notice.target.kind === 'source' ? notice.target.locator : undefined;
      const lookup = locator === undefined ? 'SELECT result FROM deliverable_dependency WHERE dep=?'
        : 'SELECT result FROM deliverable_dependency WHERE dep=? AND locator=?';
      const params = locator === undefined ? [dependencyKey(notice.target)] : [dependencyKey(notice.target), locator];
      const affected = this.#db.all(`SELECT body FROM deliverable WHERE id IN (SELECT id FROM deliverable WHERE lineage='partial' UNION ${lookup})
        AND state NOT IN ('withdrawn','superseded') ORDER BY id`, params);
      for (const row of affected) {
        const item = JSON.parse(String(row['body'])) as Deliverable;
        if (!item.dependencies.some((dep) => matches(notice.target, dep))) {
          if (item.lineage === 'partial') this.#saveImpact(notice, item.id, 'unknown-lineage');
          continue;
        }
        const reason = notice.kind === 'withdrawal' ? 'withdrawn'
          : notice.kind === 'supersession' && time(item.asOf) < time(notice.effective) && this.#usable(item, notice.actor, true) ? 'valid-as-of'
          : 'needs-review';
        this.#saveImpact(notice, item.id, reason);
      }
    });
  }

  #saveImpact(notice: CorrectionNotice, id: string, reason: Impact['reason']): void {
    this.#db.run('INSERT INTO impact VALUES (?,?,?)', [notice.id, id, reason]);
    if (reason === 'withdrawn' || reason === 'needs-review') this.#transition(id, reason, notice.actor, notice.id);
  }

  history(id: string, reviewer: string): { at: string; actor: string; state: State; reference: string }[] {
    return this.#db.transaction(() => {
      this.#standing();
      this.#allow('report', reviewer, digestOf(id));
      return this.#db.all('SELECT at,actor,state,reference FROM correction_audit WHERE result=? ORDER BY seq', [id])
        .map((row) => ({ at: String(row['at']), actor: String(row['actor']), state: row['state'] as State, reference: String(row['reference']) }));
    });
  }

  report(notice: string, reviewer: string): Impact[] {
    return this.#db.transaction(() => {
      this.#standing();
      this.#allow('report', reviewer, digestOf(notice));
      if (!this.#db.get('SELECT id FROM correction WHERE id=?', [notice])) refuse('correction notice is unavailable');
      return this.#db.all('SELECT result,reason FROM impact WHERE notice=? ORDER BY result', [notice])
        .map((row) => ({ id: String(row['result']), reason: row['reason'] as Impact['reason'] }));
    });
  }
}
