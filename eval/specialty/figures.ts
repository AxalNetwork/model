import { AxalError } from '#shared';

/**
 * The arithmetic of venture work, in whole numbers. A model should never do it: it only has to find the right inputs. Shares are
 * in basis points (hundredths of a percent). Every result is rounded down, and an input that makes no sense is an error.
 */
const whole = (min: number, ...values: number[]): void => { if (values.length === 0 || values.some((v) => !Number.isSafeInteger(v) || v < min)) throw new AxalError('FIGURE_INVALID', `every input has to be a whole number of at least ${min}`); };
const ratio = (a: number, b: number, scale: number): number => Number((BigInt(a) * BigInt(scale)) / BigInt(b));

export const FIGURES = {
  /** Full months that the cash lasts. Net burn is what goes out minus what comes in. */
  runwayMonths(cash: number, outPerMonth: number, inPerMonth: number): number {
    whole(0, cash, outPerMonth, inPerMonth);
    if (outPerMonth <= inPerMonth) throw new AxalError('FIGURE_INVALID', 'nothing is burned, so there is no runway');
    return ratio(cash, outPerMonth - inPerMonth, 1);
  },
  /** One part of a total. */
  shareBp(part: number, total: number): number { whole(0, part); whole(1, total); if (part > total) throw new AxalError('FIGURE_INVALID', 'a part cannot exceed its total'); return ratio(part, total, 10_000); },
  /** What a new investor owns after a priced round without other changes. */
  newInvestorBp(investment: number, preMoney: number): number { whole(1, investment, preMoney); return ratio(investment, preMoney + investment, 10_000); },
  /** What a holder of a share still owns when new shares are issued to others. */
  dilutedBp(heldBp: number, newOwnersBp: number): number { whole(0, heldBp, newOwnersBp); if (heldBp > 10_000 || newOwnersBp > 10_000) throw new AxalError('FIGURE_INVALID', 'a share cannot exceed the whole'); return ratio(heldBp, 10_000, 10_000 - newOwnersBp); },
  sum(...values: number[]): number { whole(0, ...values); return values.reduce((a, b) => a + b, 0); },
  /** What is left of a capacity. It can be negative, which means too much was promised. */
  left(capacity: number, ...used: number[]): number { whole(0, capacity, ...used); return used.reduce((a, b) => a - b, capacity); },
} as const;
export type FigureId = keyof typeof FIGURES;
export const figure = (id: FigureId, inputs: readonly number[]): number => (FIGURES[id] as (...n: number[]) => number)(...inputs);
