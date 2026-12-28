/** Exact fractions. Nothing is rounded before the last step, and that step always rounds down. */
import { AxalError } from '#shared';
import { parseNumber } from '../specialty/index.ts';

export type Exact = { readonly n: bigint; /** Always above zero. */ readonly d: bigint };
export const invalid = (why: string): never => { throw new AxalError('FIGURE_INVALID', why); };
const gcd = (a: bigint, b: bigint): bigint => { while (b) [a, b] = [b, a % b]; return a < 0n ? -a : a; };
export function exact(n: bigint | number, d: bigint | number = 1n): Exact {
  let [a, b] = [BigInt(n), BigInt(d)];
  if (b === 0n) invalid('nothing can be divided by zero');
  if (b < 0n) [a, b] = [-a, -b];
  const g = gcd(a, b) || 1n;
  return { n: a / g, d: b / g };
}
/** Reads `1,250.5`. Null for a number below zero and for a form that could mean two numbers, such as `1.250`. */
export function readExact(text: string): Exact | null { const v = parseNumber(text); return v ? exact(v.n, 10n ** BigInt(v.s)) : null; }
export const ZERO = exact(0), ONE = exact(1);
export const add = (...x: readonly Exact[]): Exact => x.reduce((a, b) => exact(a.n * b.d + b.n * a.d, a.d * b.d), ZERO);
export const sub = (a: Exact, b: Exact): Exact => exact(a.n * b.d - b.n * a.d, a.d * b.d);
export const mul = (a: Exact, b: Exact): Exact => exact(a.n * b.n, a.d * b.d);
export const div = (a: Exact, b: Exact): Exact => exact(a.n * b.d, a.d * b.n);
/** Below zero, zero or above zero. */
export const compare = (a: Exact, b: Exact): number => { const x = a.n * b.d - b.n * a.d; return x < 0n ? -1 : x > 0n ? 1 : 0; };
/** Down means towards the smaller number, also below zero. */
export const floor = (x: Exact): bigint => { const q = x.n / x.d; return x.n % x.d !== 0n && x.n < 0n ? q - 1n : q; };
/** The number with at most `digits` after the point, without zeros at the end. */
export function show(x: Exact, digits: number): string {
  const v = floor(mul(x, exact(10n ** BigInt(digits)))), t = (v < 0n ? -v : v).toString().padStart(digits + 1, '0');
  const text = digits ? `${t.slice(0, -digits)}.${t.slice(-digits)}`.replace(/\.?0+$/, '') : t;
  return v < 0n ? `-${text}` : text;
}
