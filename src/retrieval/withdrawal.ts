import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, copyFileSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, readSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ledgerHead, privateDir, privateFile, verifyLedger, type LedgerEntry } from '../intake/index.ts';
import { RetrievalError } from './error.ts';
import { EvidenceStore, type PurgeReceipt } from './store.ts';

export type WithdrawalHead = ReturnType<typeof ledgerHead>;
export type WithdrawalAuthority = { head: WithdrawalHead; ledger: LedgerEntry[] };

/** The head is supplied by the authority outside the copy being checked. The copy cannot tell us what happened after it was made. */
export function verifiedWithdrawal(authority: WithdrawalAuthority): LedgerEntry[] {
  const ledger = structuredClone(authority.ledger);
  verifyLedger(ledger);
  const actual = ledgerHead(ledger);
  if (actual.seq !== authority.head.seq || actual.digest !== authority.head.digest) throw new RetrievalError('withdrawal ledger does not match the current authority');
  return ledger;
}

function fileDigest(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256'), buffer = Buffer.alloc(64 * 1024);
    for (let n = readSync(fd, buffer); n; n = readSync(fd, buffer)) hash.update(buffer.subarray(0, n));
    return `sha256:${hash.digest('hex')}`;
  } finally { closeSync(fd); }
}

const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const sidecars = (path: string) => ['-journal', '-wal', '-shm'].some((suffix) => exists(path + suffix));

function readable(path: string): void {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF');
    if (!db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='meta'").get()
      || !db.prepare("SELECT value FROM meta WHERE key='schema'").get()
      || Object.values(db.prepare('PRAGMA quick_check').get() ?? {})[0] !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
      throw new RetrievalError('evidence backup failed SQLite verification');
    }
  } finally { db.close(); }
}

/** Restores one standalone retrieval store in private staging. It publishes only a verified, cleaned image. */
export function restoreEvidenceBackup(o: {
  snapshot: string; digest: string; target: string; now: () => string; authority: () => WithdrawalAuthority;
}): PurgeReceipt {
  const start = o.authority(), ledger = verifiedWithdrawal(start);
  const source = privateFile(o.snapshot), parent = privateDir(dirname(o.target)), target = join(parent, basename(o.target));
  if (exists(target) || sidecars(target)) throw new RetrievalError('evidence restore target exists');
  if (sidecars(source)) throw new RetrievalError('evidence backup must be a standalone image');
  if (!/^sha256:[0-9a-f]{64}$/.test(o.digest)) throw new RetrievalError('evidence backup requires an approved digest');

  const staging = mkdtempSync(join(parent, '.evidence-restore-')), image = join(staging, 'index.db');
  try {
    copyFileSync(source, image, constants.COPYFILE_EXCL);
    chmodSync(image, 0o600);
    if (fileDigest(image) !== o.digest) throw new RetrievalError('evidence backup digest differs from its approval');
    readable(image);
    const store = new EvidenceStore(image);
    let receipt: PurgeReceipt;
    try {
      // A pinned backup can contain cached answers and older authority. Neither is released.
      receipt = store.purge(ledger, o.now());
    } finally { store.close(); }
    readable(image);
    if (sidecars(image) || sidecars(target)) throw new RetrievalError('evidence restore cannot publish with SQLite sidecars');
    const file = openSync(image, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { fsyncSync(file); } finally { closeSync(file); }
    const current = o.authority();
    verifiedWithdrawal(current);
    if (current.head.seq !== receipt.seq || current.head.digest !== receipt.head || receipt.remaining !== 0) {
      throw new RetrievalError('evidence restore requires cleanup against the current authority');
    }
    // Link fails if another process created the destination after the preflight.
    linkSync(image, target);
    unlinkSync(image);
    const dir = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY);
    try { fsyncSync(dir); } finally { closeSync(dir); }
    return receipt;
  } finally { rmSync(staging, { recursive: true, force: true }); }
}
