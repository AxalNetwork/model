import { execFileSync } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { AxalError, digestOf, nowUtc, type Clock, type Database } from '#shared';
import type { ModelAdapter } from './contract.ts';
import type { ModelEntry } from './registry.ts';

/** What the operating system knows about processes. Null means that nobody can tell, which never frees memory. */
export type Machine = {
  /** Changes with each start of the computer, and with nothing else. */ boot: string;
  /** Processes can only be compared inside one of these. Two containers have two. */ space: string;
  pid: number; /** When a process started, so that a number that was used again is not taken for the old process. */ started: (pid: number) => string | null;
  alive: (pid: number) => boolean | null;
};
export function thisMachine(): Machine {
  const ask = (file: string, ...args: string[]): string | null => { try { return execFileSync(file, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; } };
  const linux = process.platform === 'linux';
  const read = (path: string): string | null => { try { return readFileSync(path, 'utf8').trim() || null; } catch { return null; } };
  const boot = linux ? read('/proc/sys/kernel/random/boot_id') : ask('/usr/sbin/sysctl', '-n', 'kern.bootsessionuuid');
  let space: string | null = null;
  try { space = linux ? readlinkSync('/proc/self/ns/pid') : 'one'; } catch { /* Unknown. */ }
  if (boot === null || space === null) throw new AxalError('HOST_UNKNOWN', 'this computer does not say when it started, so memory cannot be shared safely');
  return {
    boot, space, pid: process.pid,
    started: (pid) => { if (!linux) return ask('/bin/ps', '-o', 'lstart=', '-p', String(pid)); const s = read(`/proc/${pid}/stat`); return s === null ? null : s.slice(s.lastIndexOf(')') + 2).split(' ')[19] ?? null; },
    alive: (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH' ? false : (e as NodeJS.ErrnoException).code === 'EPERM' ? true : null; } },
  };
}

export type HostMemoryOptions = {
  /** A name for this computer, from the settings of the host program. A file of another computer is refused. */ hostId: string;
  /** For all models together. The first owner sets it, and nobody can open the same file with another number. */ capacityBytes: number;
  clock: Clock; machine?: Machine;
};
export type HostResident = {
  id: number; modelId: string; bytes: number; kind: 'managed' | 'external' | 'whole'; since: string;
  /** `gone`: the program that started it has ended. The model may still be there, so the memory stays charged. */ owner: 'running' | 'gone' | 'unknown' | 'none';
};
/** One charge. Releasing it says: the runtime has really ended. */
export type HostTicket = { readonly id: number; release(): void };
type Holder = { id: number; count: number; modelDigest: string };

const MIGRATIONS = [{ id: 1, name: 'residents', sql: `
CREATE TABLE host (one INTEGER PRIMARY KEY CHECK (one = 1), host_id TEXT NOT NULL, capacity INTEGER NOT NULL CHECK (capacity > 0)) STRICT;
CREATE TABLE resident (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL CHECK (kind IN ('managed', 'external', 'whole')), residence TEXT UNIQUE, model_id TEXT NOT NULL, weights TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes >= 0), since TEXT NOT NULL, boot TEXT NOT NULL, space TEXT NOT NULL, pid INTEGER NOT NULL, started TEXT
) STRICT;` }];

/**
 * One account of model memory for all programs on one computer. It lives in one SQLite file on a local disk, so a
 * check and its charge are one step even between processes. A request never names the file or the capacity.
 *
 * Time frees nothing here. A charge ends when its owner confirms that the runtime ended, when the computer was started
 * again, or when a person confirms it with `recover`. A program that was killed can leave its runtime behind.
 */
export class HostMemory {
  readonly #db: Database; readonly #o: HostMemoryOptions; readonly #machine: Machine;
  /** Charges of this process. Two gateways with the same adapter object share one runtime and one charge. */
  readonly #mine = new Map<ModelAdapter, Holder>();
  readonly #released = new WeakSet<HostTicket>();
  constructor(db: Database, options: HostMemoryOptions) {
    const { hostId, capacityBytes } = options;
    if (!/^[a-z0-9][a-z0-9._-]{0,119}$/.test(hostId) || !Number.isSafeInteger(capacityBytes) || capacityBytes < 1) throw new AxalError('CONFIG_INVALID', 'the host needs a name and a capacity');
    this.#db = db; this.#o = options; this.#machine = options.machine ?? thisMachine();
    db.migrate('host_memory', MIGRATIONS);
    db.transaction(() => {
      const h = db.get('SELECT host_id, capacity FROM host');
      if (!h) db.run('INSERT INTO host VALUES (1, ?, ?)', [hostId, capacityBytes]);
      else if (h['host_id'] !== hostId || h['capacity'] !== capacityBytes) throw new AxalError('HOST_CONFLICT', 'this file belongs to another computer, or was opened with another capacity');
      // Only a runtime that this software started is surely gone after a restart. One of the operator may start by itself.
      db.run("DELETE FROM resident WHERE kind != 'external' AND boot != ?", [this.#machine.boot]);
    });
  }
  get capacityBytes(): number { return this.#o.capacityBytes; }
  usedBytes(): number { return Number(this.#db.get('SELECT coalesce(sum(bytes), 0) AS n FROM resident')!['n']); }

  /** Would this model fit if those charges ended? Nothing is reserved, and `claim` asks again. */
  fits(entry: ModelEntry, adapter: ModelAdapter, without: readonly HostTicket[] = []): boolean {
    if (this.#whole()) return false;
    if (this.#local(entry, adapter) || this.#external(entry, adapter)) return true;
    const less = without.reduce((n, t) => n + Number(this.#db.get('SELECT bytes FROM resident WHERE id = ?', [t.id])?.['bytes'] ?? 0), 0);
    return this.usedBytes() - less + entry.memory.peakBytes <= this.#o.capacityBytes;
  }
  /** Charges a model before it starts. `ended` are models whose end was confirmed: their charges go in the same step, also after a refusal. */
  claim(entry: ModelEntry, adapter: ModelAdapter, ended: readonly HostTicket[] = []): HostTicket | 'INSUFFICIENT_MEMORY' {
    // The file goes back after an error, so what this process remembers has to go back as well. Otherwise nobody could end those charges.
    const before = [...this.#mine].map(([a, h]) => [a, h, h.count] as const), open = ended.filter((t) => !this.#released.has(t));
    try { return this.#claim(entry, adapter, ended); } catch (error) {
      this.#mine.clear(); for (const [a, h, count] of before) { h.count = count; this.#mine.set(a, h); }
      for (const t of open) this.#released.delete(t);
      throw error;
    }
  }
  #claim(entry: ModelEntry, adapter: ModelAdapter, ended: readonly HostTicket[]): HostTicket | 'INSUFFICIENT_MEMORY' {
    return this.#db.transaction(() => {
      for (const t of ended) t.release();
      this.#intact();
      if (this.#whole()) return 'INSUFFICIENT_MEMORY';
      const mine = this.#local(entry, adapter);
      if (mine) { mine.count += 1; return this.#ticket(adapter, mine); }
      const there = this.#external(entry, adapter);
      if (!there && this.usedBytes() + entry.memory.peakBytes > this.#o.capacityBytes) return 'INSUFFICIENT_MEMORY';
      const id = there ?? this.#insert(adapter.managed ? 'managed' : 'external', adapter.managed ? null : adapter.residence ?? null, entry.id, entry.weightsDigest, entry.memory.peakBytes);
      const held = { id, count: 1, modelDigest: digestOf(entry) }; this.#mine.set(adapter, held);
      return this.#ticket(adapter, held);
    });
  }
  /** True when somebody else in this process uses the same runtime, so it must not be ended now. */
  shared(adapter: ModelAdapter): boolean { return (this.#mine.get(adapter)?.count ?? 0) > 1; }

  /** Charges a model that an operator started and that no gateway may have asked yet. Calling it again changes nothing. */
  declare(entry: ModelEntry, adapter: ModelAdapter): void {
    if (adapter.managed || !adapter.residence) throw new AxalError('CONFIG_INVALID', 'only a named runtime of the operator can be declared');
    this.#db.transaction(() => {
      if (this.#external(entry, adapter)) return;
      if (this.usedBytes() + entry.memory.peakBytes > this.#o.capacityBytes) throw new AxalError('INSUFFICIENT_MEMORY', 'the models of the operator do not fit into the capacity');
      this.#insert('external', adapter.residence!, entry.id, entry.weightsDigest, entry.memory.peakBytes);
    });
  }
  /** For a measurement: the whole computer, or nothing. `own` are runtimes of the operator that the measurement itself uses. */
  whole(label: string, own: readonly ModelAdapter[] = []): HostTicket | 'INSUFFICIENT_MEMORY' {
    return this.#db.transaction(() => {
      const allowed = new Set(own.flatMap((a) => a.residence ?? []));
      const rows = this.#db.all('SELECT residence, bytes FROM resident');
      if (rows.some((r) => typeof r['residence'] !== 'string' || !allowed.has(r['residence']))) return 'INSUFFICIENT_MEMORY';
      const id = this.#insert('whole', null, label, 'none', this.#o.capacityBytes - rows.reduce((n, r) => n + Number(r['bytes']), 0));
      return { id, release: () => { this.#db.run('DELETE FROM resident WHERE id = ?', [id]); } };
    });
  }

  residents(): HostResident[] {
    return this.#db.all('SELECT * FROM resident ORDER BY id').map((r) => ({ id: Number(r['id']), modelId: String(r['model_id']), bytes: Number(r['bytes']), kind: r['kind'] as HostResident['kind'], since: String(r['since']), owner: r['kind'] === 'external' ? 'none' : this.#owner(r) }));
  }
  /**
   * A person looked and says that this runtime has ended. While its owner runs, only the owner can say so. What the
   * person saw belongs in the log of the host. The returned record is for that.
   */
  recover(id: number, by: string): HostResident & { recoveredBy: string; at: string } {
    if (!/^human:[a-z0-9-]{1,60}$/.test(by)) throw new AxalError('NOT_AUTHORIZED', 'only a person can confirm this');
    return this.#db.transaction(() => {
      const r = this.residents().find((x) => x.id === id);
      if (!r) throw new AxalError('NOT_FOUND', 'there is no such charge');
      if (r.owner === 'running' || [...this.#mine.values()].some((m) => m.id === id)) throw new AxalError('MODEL_BUSY', 'the program that owns it is running');
      this.#db.run('DELETE FROM resident WHERE id = ?', [id]);
      return { ...r, recoveredBy: by, at: nowUtc(this.#o.clock) };
    });
  }

  #owner(r: Record<string, unknown>): 'running' | 'gone' | 'unknown' {
    const m = this.#machine, pid = Number(r['pid']);
    // Charges from before a restart went when the file was opened.
    if (r['space'] !== m.space) return 'unknown';
    const alive = m.alive(pid);
    if (alive !== true) return alive === false ? 'gone' : 'unknown';
    const now = m.started(pid);
    return now === null || r['started'] === null ? 'unknown' : now === r['started'] ? 'running' : 'gone';
  }
  /** The row of a named runtime that is charged already. Another model behind the same name means that the account is wrong. */
  #external(entry: ModelEntry, adapter: ModelAdapter): number | null {
    if (adapter.managed || !adapter.residence) return null;
    const r = this.#db.get('SELECT id, model_id, weights, bytes FROM resident WHERE residence = ?', [adapter.residence]);
    if (!r) return null;
    if (r['model_id'] !== entry.id || r['weights'] !== entry.weightsDigest || r['bytes'] !== entry.memory.peakBytes) throw new AxalError('HOST_CONFLICT', 'another model is charged for this runtime');
    return Number(r['id']);
  }
  #local(entry: ModelEntry, adapter: ModelAdapter): Holder | undefined {
    const held = this.#mine.get(adapter);
    if (held && held.modelDigest !== digestOf(entry)) throw new AxalError('HOST_CONFLICT', 'another model is charged for this adapter');
    return held;
  }
  #whole(): boolean { return this.#db.get("SELECT 1 FROM resident WHERE kind = 'whole' LIMIT 1") !== undefined; }
  /** Somebody else who edits or replaces the file would let two models into the same memory. */
  #intact(): void {
    for (const h of this.#mine.values()) if (!this.#db.get('SELECT id FROM resident WHERE id = ?', [h.id])) throw new AxalError('HOST_CONFLICT', 'a charge of this program is missing from the file');
  }
  #insert(kind: HostResident['kind'], residence: string | null, modelId: string, weights: string, bytes: number): number {
    const m = this.#machine;
    return Number(this.#db.get('INSERT INTO resident (kind, residence, model_id, weights, bytes, since, boot, space, pid, started) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id', [kind, residence, modelId, weights, bytes, nowUtc(this.#o.clock), m.boot, m.space, m.pid, m.started(m.pid)])!['id']);
  }
  #ticket(adapter: ModelAdapter, held: Holder): HostTicket {
    const ticket: HostTicket = { id: held.id, release: () => {
      if (this.#released.has(ticket)) return;
      // Nobody here can end a runtime of the operator, so its charge stays after the last user has left.
      if (held.count === 1 && adapter.managed) this.#db.run('DELETE FROM resident WHERE id = ?', [held.id]);
      this.#released.add(ticket); held.count -= 1;
      if (held.count === 0) this.#mine.delete(adapter);
    } };
    return ticket;
  }
}
