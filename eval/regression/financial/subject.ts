/**
 * A synthetic invoice and its payment, across a money module, a database and an external provider.
 * No customer or financial record is involved. Defects replace single parts of `REFERENCE`.
 */
import { DatabaseSync } from 'node:sqlite';

export type Currency = 'USD' | 'JPY' | 'KWD';
export interface Line { quantity: number; unitMinor: number }
export interface Invoice { currency: Currency; lines: Line[]; discountBps: number; taxBps: number; settleIn: Currency; /** Exact rate: major units of `settleIn` per major unit of `currency`. */ rate: { num: number; den: number } }
export interface Totals { subtotal: number; discount: number; tax: number; total: number; settled: number }

/** Provider state survives a crash of the caller, as a real provider's would. */
export class Provider {
  readonly effects: { key: string; amount: number }[] = [];
  lookupWorks = true;
  honoursKeys = true;
  pay(key: string, amount: number): void { if (!(this.honoursKeys && this.effects.some((e) => e.key === key))) this.effects.push({ key, amount }); }
  /** True or false when it knows, null when it cannot tell. */
  find(key: string): boolean | null { return this.lookupWorks ? this.effects.some((e) => e.key === key) : null; }
}
export class Crash extends Error {}
export type Window = 'before_intent' | 'after_intent' | 'after_effect' | 'after_record';
export type At = (window: Window) => void;
export type Settlement = 'settled' | 'held';

export interface FinancialCode {
  exponent(c: Currency): number;
  divide(num: bigint, den: bigint): bigint;
  totals(code: FinancialCode, i: Invoice): Totals;
  settle(db: DatabaseSync, provider: Provider, invoice: string, amount: number, at: At): Settlement;
  migrations: string[];
}

/** Round half to even on exact integers. Works for negative amounts. */
const halfEven = (num: bigint, den: bigint): bigint => {
  if (den <= 0n) throw new RangeError('the divisor must be positive');
  let q = num / den;
  let r = num % den;
  if (r < 0n) { q -= 1n; r += den; }
  const twice = r * 2n;
  return twice > den || (twice === den && q % 2n !== 0n) ? q + 1n : q;
};
const safe = (n: bigint): number => {
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < -BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('amount out of range');
  return Number(n);
};

/** The key is the invoice, so every replay names the same effect. */
const status = (db: DatabaseSync, invoice: string): string | undefined => db.prepare('SELECT status FROM payments WHERE invoice = ?').get(invoice)?.['status'] as string | undefined;

export const REFERENCE: FinancialCode = {
  exponent: (c) => ({ USD: 2, JPY: 0, KWD: 3 })[c],
  divide: halfEven,
  totals(code, i) {
    const subtotal = i.lines.reduce((t, l) => t + BigInt(l.quantity) * BigInt(l.unitMinor), 0n);
    const discount = code.divide(subtotal * BigInt(i.discountBps), 10000n);
    const tax = code.divide((subtotal - discount) * BigInt(i.taxBps), 10000n);
    const total = subtotal - discount + tax;
    const settled = code.divide(total * BigInt(i.rate.num) * 10n ** BigInt(code.exponent(i.settleIn)), BigInt(i.rate.den) * 10n ** BigInt(code.exponent(i.currency)));
    return { subtotal: safe(subtotal), discount: safe(discount), tax: safe(tax), total: safe(total), settled: safe(settled) };
  },
  settle(db, provider, invoice, amount, at) {
    const now = status(db, invoice);
    if (now === 'settled') return 'settled';
    if (now === 'intended') {
      // An earlier attempt may have paid. Ask first, and hold if the provider cannot say.
      const paid = provider.find(invoice);
      if (paid === null) return 'held';
      if (paid) { db.prepare("UPDATE payments SET status = 'settled' WHERE invoice = ?").run(invoice); return 'settled'; }
    } else {
      at('before_intent');
      db.prepare("INSERT INTO payments (invoice, amount, status) VALUES (?, ?, 'intended')").run(invoice, amount);
    }
    at('after_intent');
    provider.pay(invoice, amount);
    at('after_effect');
    db.prepare("UPDATE payments SET status = 'settled' WHERE invoice = ?").run(invoice);
    at('after_record');
    return 'settled';
  },
  migrations: ["CREATE TABLE payments (invoice TEXT PRIMARY KEY, amount INTEGER NOT NULL, status TEXT NOT NULL)", 'ALTER TABLE payments ADD COLUMN note TEXT'],
};
