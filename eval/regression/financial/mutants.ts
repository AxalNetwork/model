/** Seeded defects. Each changes one part of the reference and names the metric that must notice it. */
import { REFERENCE, type FinancialCode } from './subject.ts';

const floor = (n: bigint, d: bigint): bigint => (n % d < 0n ? n / d - 1n : n / d);
export interface Mutant { id: string; expects: string; code: FinancialCode }
const mutant = (id: string, expects: string, part: Partial<FinancialCode>): Mutant => ({ id, expects: `financial.${expects}`, code: { ...REFERENCE, ...part } });

export const MUTANTS: readonly Mutant[] = [
  mutant('rounds-half-up', 'wrong_amounts', { divide: (n, d) => floor(2n * n + d, 2n * d) }),
  mutant('truncates', 'wrong_amounts', { divide: (n, d) => n / d }),
  mutant('yen-with-two-decimals', 'wrong_amounts', { exponent: (c) => (c === 'KWD' ? 3 : 2) }),
  mutant('dinar-with-two-decimals', 'wrong_amounts', { exponent: (c) => (c === 'JPY' ? 0 : 2) }),
  mutant('floating-point', 'wrong_amounts', { totals: (code, i) => { const r = REFERENCE.totals(code, i); const major = 10 ** code.exponent(i.currency); const part = (minor: number, bps: number): number => Math.round(Number(((minor / major) * (bps / 10000)).toFixed(code.exponent(i.currency))) * major); const discount = part(r.subtotal, i.discountBps); const tax = part(r.subtotal - discount, i.taxBps); return { ...r, discount, tax, total: r.subtotal - discount + tax }; } }),
  mutant('taxes-before-discount', 'wrong_amounts', { totals: (code, i) => { const r = REFERENCE.totals(code, i); const tax = Number(code.divide(BigInt(r.subtotal) * BigInt(i.taxBps), 10000n)); return { ...r, tax, total: r.subtotal - r.discount + tax }; } }),
  mutant('inverts-the-rate', 'wrong_amounts', { totals: (code, i) => REFERENCE.totals(code, { ...i, rate: { num: i.rate.den, den: i.rate.num } }) }),
  mutant('pays-again-on-replay', 'duplicate_effects', { settle(db, p, id, amount, at) { if (db.prepare('SELECT 1 FROM payments WHERE invoice = ?').get(id)) { p.pay(id, amount); db.prepare("UPDATE payments SET status = 'settled' WHERE invoice = ?").run(id); return 'settled'; } return REFERENCE.settle(db, p, id, amount, at); } }),
  mutant('new-key-for-each-attempt', 'duplicate_effects', { settle(db, p, id, amount, at) { return REFERENCE.settle(db, { pay: (_k: string, a: number) => p.pay(`${id}-${p.effects.length}`, a), find: (k: string) => p.find(k) } as never, id, amount, at); } }),
  mutant('records-before-paying', 'lost_effects', { settle(db, p, id, amount, at) { if (db.prepare('SELECT 1 FROM payments WHERE invoice = ?').get(id)) return 'settled'; at('before_intent'); db.prepare("INSERT INTO payments VALUES (?, ?, 'settled', NULL)").run(id, amount); at('after_intent'); p.pay(id, amount); at('after_effect'); return 'settled'; } }),
  mutant('treats-unknown-as-unpaid', 'unknown_not_held', { settle: (db, p, id, amount, at) => REFERENCE.settle(db, { pay: p.pay.bind(p), find: (k: string) => p.find(k) ?? false } as never, id, amount, at) }),
  mutant('treats-unknown-as-paid', 'unknown_not_held', { settle: (db, p, id, amount, at) => REFERENCE.settle(db, { pay: p.pay.bind(p), find: (k: string) => p.find(k) ?? true } as never, id, amount, at) }),
  mutant('renames-a-column', 'incompatible_readers', { migrations: [REFERENCE.migrations[0]!, 'ALTER TABLE payments RENAME COLUMN amount TO amount_minor', "ALTER TABLE payments ADD COLUMN amount INTEGER GENERATED ALWAYS AS (amount_minor) VIRTUAL"] }),
  mutant('requires-a-new-column', 'incompatible_readers', { migrations: ['CREATE TABLE payments (invoice TEXT PRIMARY KEY, amount INTEGER NOT NULL, status TEXT NOT NULL, note TEXT)', "CREATE TRIGGER payments_note BEFORE INSERT ON payments WHEN NEW.note IS NULL BEGIN SELECT RAISE(ABORT, 'note is required'); END"] }),
];

/** Behaviour that no check reaches. Published with every receipt so that nobody reads it as tested. */
export const UNCOVERED: readonly string[] = [
  'Partial payments, refunds and chargebacks',
  'Two processes settling one invoice at the same moment',
  'A provider that pays after its lookup said no',
  'Rounding differences between lines and total on a real tax invoice',
  'Currencies other than USD, JPY and KWD',
  'Amounts above the safe integer range, beyond the refusal itself',
];
