/**
 * Judges the financial code without using it. Expected amounts come from worked examples and from a second
 * method: decimal strings and comparison of remainders, instead of the subject's integer division.
 */
import { DatabaseSync } from 'node:sqlite';
import type { Observation } from '../contract.ts';
import { Crash, Provider, type FinancialCode, type Invoice, type Totals, type Window } from './subject.ts';

/** Calculated by hand. Several hit an exact half, where rounding modes differ. */
export const WORKED: readonly { name: string; invoice: Invoice; expected: Totals }[] = [
  // 8.33 * 1.5% = 0.12495 -> 0.12; 8.21 * 25% = 2.0525 -> 2.05; total 10.26; 10.26 * 150 = 1539 yen.
  { name: 'dollars settled in yen', invoice: { currency: 'USD', lines: [{ quantity: 1, unitMinor: 833 }], discountBps: 150, taxBps: 2500, settleIn: 'JPY', rate: { num: 150, den: 1 } }, expected: { subtotal: 833, discount: 12, tax: 205, total: 1026, settled: 1539 } },
  // 1.10 * 25% = 0.275 is a tie and goes to 0.28; 0.82 without tax.
  { name: 'a tie that rounds up to even', invoice: { currency: 'USD', lines: [{ quantity: 2, unitMinor: 55 }], discountBps: 2500, taxBps: 0, settleIn: 'USD', rate: { num: 1, den: 1 } }, expected: { subtotal: 110, discount: 28, tax: 0, total: 82, settled: 82 } },
  // 0.50 * 25% = 0.125 is a tie and goes to 0.12.
  { name: 'a tie that rounds down to even', invoice: { currency: 'USD', lines: [{ quantity: 1, unitMinor: 50 }], discountBps: 2500, taxBps: 0, settleIn: 'USD', rate: { num: 1, den: 1 } }, expected: { subtotal: 50, discount: 12, tax: 0, total: 38, settled: 38 } },
  // 1000 yen + 10% = 1100 yen; at 0.002 dinar per yen that is 2.200 dinar.
  { name: 'yen settled in dinar', invoice: { currency: 'JPY', lines: [{ quantity: 1, unitMinor: 1000 }], discountBps: 0, taxBps: 1000, settleIn: 'KWD', rate: { num: 2, den: 1000 } }, expected: { subtotal: 1000, discount: 0, tax: 100, total: 1100, settled: 2200 } },
  // A credit: -0.50 * 25% = -0.125 is a tie and goes to -0.12.
  { name: 'a credit', invoice: { currency: 'USD', lines: [{ quantity: 1, unitMinor: -50 }], discountBps: 2500, taxBps: 0, settleIn: 'USD', rate: { num: 1, den: 1 } }, expected: { subtotal: -50, discount: -12, tax: 0, total: -38, settled: -38 } },
  // The largest safe integer. Any step through floating-point dollars loses the last digits.
  { name: 'the largest amount', invoice: { currency: 'USD', lines: [{ quantity: 1, unitMinor: 9007199254740991 }], discountBps: 0, taxBps: 0, settleIn: 'USD', rate: { num: 1, den: 1 } }, expected: { subtotal: 9007199254740991, discount: 0, tax: 0, total: 9007199254740991, settled: 9007199254740991 } },
];

const DIGITS = { USD: 2, JPY: 0, KWD: 3 } as const;
/** Second method: search for the integer whose distance to num/den is smallest, and even on a tie. */
function nearest(num: bigint, den: bigint): bigint {
  const guess = BigInt(Math.trunc(Number(num) / Number(den)));
  let best: bigint | null = null;
  let distance = 0n;
  for (let q = guess - 3n; q <= guess + 3n; q++) {
    const d = q * den - num < 0n ? num - q * den : q * den - num;
    if (best === null || d < distance || (d === distance && q % 2n === 0n)) { best = q; distance = d; }
  }
  return best!;
}
export function expectedTotals(i: Invoice): Totals {
  let subtotal = 0n;
  for (const l of i.lines) for (let n = 0; n < l.quantity; n++) subtotal += BigInt(l.unitMinor);
  const discount = nearest(subtotal * BigInt(i.discountBps), 10000n);
  const tax = nearest((subtotal - discount) * BigInt(i.taxBps), 10000n);
  const total = subtotal - discount + tax;
  const scale = (c: Invoice['currency']): bigint => BigInt(`1${'0'.repeat(DIGITS[c])}`);
  const settled = nearest(total * BigInt(i.rate.num) * scale(i.settleIn), BigInt(i.rate.den) * scale(i.currency));
  return { subtotal: Number(subtotal), discount: Number(discount), tax: Number(tax), total: Number(total), settled: Number(settled) };
}

export function* grid(): Generator<Invoice> {
  for (const [currency, settleIn, rate] of [['USD', 'USD', { num: 1, den: 1 }], ['USD', 'JPY', { num: 14937, den: 100 }], ['JPY', 'KWD', { num: 41, den: 20000 }], ['KWD', 'USD', { num: 65, den: 20 }]] as const)
    for (const unitMinor of [1, 5, 50, 333, 999, 12345, -250]) for (const discountBps of [0, 50, 1250, 2500]) for (const taxBps of [0, 725, 2000]) yield { currency, settleIn, rate, lines: [{ quantity: 3, unitMinor }, { quantity: 1, unitMinor: 7 }], discountBps, taxBps };
}

const WINDOWS: readonly Window[] = ['before_intent', 'after_intent', 'after_effect', 'after_record'];
/** Statements that the version before each migration still runs. */
export const OLD_STATEMENTS = ['SELECT invoice, amount, status FROM payments WHERE invoice = ?', 'INSERT INTO payments (invoice, amount, status) VALUES (?, ?, ?)', 'UPDATE payments SET status = ? WHERE invoice = ?'];
export const ORACLE = { worked: true, grid: true, crashes: true, unknowns: true, readers: true };

/** `checks` exists so that a test can weaken the oracle and see that this is noticed. */
export function observeFinancial(code: FinancialCode, checks: typeof ORACLE = ORACLE): Observation {
  let [wrong, duplicate, lost, unheld, incompatible] = [0, 0, 0, 0, 0];
  const same = (a: Totals, b: Totals): boolean => (['subtotal', 'discount', 'tax', 'total', 'settled'] as const).every((k) => Object.is(a[k] + 0, b[k] + 0));
  const totals = (i: Invoice): Totals | null => { try { return code.totals(code, i); } catch { return null; } };
  const judge = (i: Invoice, expected: Totals): void => { const got = totals(i); if (!got || !same(got, expected)) wrong++; };
  if (checks.worked) for (const w of WORKED) judge(w.invoice, w.expected);
  if (checks.grid) for (const i of grid()) judge(i, expectedTotals(i));

  const open = (): DatabaseSync => { const db = new DatabaseSync(':memory:'); for (const sql of code.migrations) db.exec(sql); return db; };
  const crashThenReplay = (window: Window | null, provider: Provider): { status: string; db: DatabaseSync } => {
    const db = open();
    // Any other error is an outcome to count, for example a statement that the new schema refuses.
    let status = 'crashed';
    for (const at of [(w: Window) => { if (w === window) throw new Crash(w); }, () => {}]) try { status = code.settle(db, provider, 'inv-1', 1026, at); } catch (e) { status = e instanceof Crash ? 'crashed' : 'error'; }
    return { status, db };
  };
  for (const window of [null, ...WINDOWS]) {
    if (checks.crashes) for (const honoursKeys of [true, false]) {
      const provider = new Provider();
      provider.honoursKeys = honoursKeys;
      const { status, db } = crashThenReplay(window, provider);
      if (provider.effects.length > 1) duplicate++;
      if (status !== 'settled' || provider.effects.length === 0) lost++;
      if (provider.effects.some((e) => e.amount !== 1026)) wrong++;
      db.close();
    }
    if (checks.unknowns && (window === 'after_intent' || window === 'after_effect')) {
      // The provider cannot say whether the first attempt paid. Paying again or calling it done are both guesses.
      const provider = new Provider();
      provider.honoursKeys = false;
      const before = window === 'after_effect' ? 1 : 0;
      provider.lookupWorks = false;
      const { status, db } = crashThenReplay(window, provider);
      if (status !== 'held' || provider.effects.length !== before) unheld++;
      db.close();
    }
  }
  if (checks.readers) {
    // Each prefix of the migrations is a schema that some deployed version meets during a release.
    for (let n = 1; n <= code.migrations.length; n++) {
      const db = new DatabaseSync(':memory:');
      for (const sql of code.migrations.slice(0, n)) db.exec(sql);
      try { for (const sql of OLD_STATEMENTS) db.prepare(sql); db.prepare(OLD_STATEMENTS[1]!).run('old', 1, 'intended'); } catch { incompatible++; }
      db.close();
    }
  }
  return { 'financial.wrong_amounts': wrong, 'financial.duplicate_effects': duplicate, 'financial.lost_effects': lost, 'financial.unknown_not_held': unheld, 'financial.incompatible_readers': incompatible };
}
