/**
 * The arithmetic of venture finance (#220, #143). Code does all of it, a model none. Every function takes exact numbers and gives
 * exact numbers. An input for which a formula has no meaning is an error and never a result.
 */
import { add, compare, div, exact, floor, invalid, mul, ONE, sub, ZERO, type Exact } from './exact.ts';

/** Changes when a formula, a convention or the rounding does. */
export const FINANCE_FORMULAS = 'axal.finance-figures/4';
const needs = (ok: boolean, why: string): void => { if (!ok) invalid(why); };
const positive = (x: Exact): boolean => compare(x, ZERO) > 0, notNegative = (...x: Exact[]): boolean => x.every((v) => compare(v, ZERO) >= 0), whole = (x: Exact): boolean => x.d === 1n;
const share = (part: Exact, all: Exact): Exact => { needs(positive(all), 'a share needs a total above zero'); return div(part, all); };

/** What the investors of a fund paid in, got back, and still hold on paper. */
export function fundMultiples(o: { paidIn: Exact; distributed: Exact; netAssetValue: Exact }): { dpi: Exact; rvpi: Exact; tvpi: Exact } {
  needs(positive(o.paidIn) && notNegative(o.distributed, o.netAssetValue), 'multiples need paid-in capital, and no part below zero');
  return { dpi: div(o.distributed, o.paidIn), rvpi: div(o.netAssetValue, o.paidIn), tvpi: div(add(o.distributed, o.netAssetValue), o.paidIn) };
}
/** Promised, called and invested are three different amounts. What was called and not invested went to fees or is still there. */
export function capitalAccount(o: { committed: Exact; paidIn: Exact; deployed: readonly Exact[] }): { uncalled: Exact; paidInShare: Exact; deployed: Exact; deployedShare: Exact } {
  const deployed = add(...o.deployed);
  needs(notNegative(o.paidIn, ...o.deployed) && compare(o.paidIn, o.committed) <= 0, 'more was paid in than promised, so the promise needs another definition');
  return { uncalled: sub(o.committed, o.paidIn), paidInShare: share(o.paidIn, o.committed), deployed, deployedShare: share(deployed, o.committed) };
}
/**
 * The yearly return of equally spaced flows, in whole basis points and rounded down. Each flow counts at the end of its step.
 * It is refused when the flows change their sign more than once, because then more than one rate may fit, and nothing here decides which.
 */
export function yearlyReturnBp(flows: readonly Exact[], stepsPerYear: 1 | 4): bigint {
  needs(stepsPerYear===1||stepsPerYear===4,'yearly return supports years or quarters');
  const signs = flows.map((f) => compare(f, ZERO)).filter((s) => s !== 0), changes = signs.filter((s, i) => i > 0 && s !== signs[i - 1]).length;
  needs(signs[0] === -1 && changes === 1, 'a return needs payments first, and one change of direction');
  const unit = lcm(flows.map((f) => f.d)), cents = flows.map((f) => (f.n * unit) / f.d), last = cents.length - 1;
  // The sign of the value of all flows at the end of the last step, with the step growing by a / b. No division, so it is exact.
  const worth = (a: bigint, b: bigint): bigint => { let sum = 0n, down = 1n; for (const c of cents) { sum = sum * a + c * down; down *= b; } return sum; };
  // Works in yearly basis points for years. A quarter is found in millionths of a basis point, and its fourth power is rounded down.
  const scale = stepsPerYear === 1 ? 10_000n : 10_000_000_000n;
  let low = 1n, high = scale * 1000n;
  needs(last > 0 && worth(high, scale) < 0n, 'the return is above every sensible rate'); needs(worth(low, scale) > 0n, 'nothing came back');
  while (high - low > 1n) { const mid = (low + high) / 2n; if (worth(mid, scale) >= 0n) low = mid; else high = mid; }
  const year = (x: bigint): bigint => (x ** BigInt(stepsPerYear) * 10_000n) / scale ** BigInt(stepsPerYear) - 10_000n;
  if (year(low) === year(low + 1n) || stepsPerYear === 1) return year(low);
  // The quarter lies between two neighbours on both sides of a basis point. Only an exact hit of that point can be told apart here.
  const next = year(low + 1n); if (worth(low, scale) !== 0n && !isRoot(cents, exact(next + 10_000n, 10_000n))) invalid('the return is too close to a rounding step');
  return worth(low, scale) === 0n ? year(low) : next;
}
/** Do the flows add up to exactly nothing when a year of four steps grows by `yearly`? The root is taken only where it is a fraction. */
function isRoot(cents: readonly bigint[], yearly: Exact): boolean {
  let growth = yearly, every = 4;
  while (every > 1) { const n = root(growth.n), d = root(growth.d); if (n === null || d === null) break; growth = exact(n, d); every /= 2; }
  // `every` steps grow by `growth`, and smaller powers of that root are independent of each other.
  const sums = Array.from({ length: every }, () => ZERO), last = cents.length - 1;
  cents.forEach((c, i) => { const left = last - i; let v = exact(c); for (let k = 0; k < Math.floor(left / every); k++) v = mul(v, growth); sums[left % every] = add(sums[left % every]!, v); });
  return sums.every((x) => x.n === 0n);
}
function root(n: bigint): bigint | null { let x = BigInt(Math.floor(Math.sqrt(Number(n)))); while (x * x > n) x--; while ((x + 1n) * (x + 1n) <= n) x++; return x * x === n ? x : null; }
const lcm = (d: readonly bigint[]): bigint => d.reduce((a, b) => { let [x, y] = [a, b]; while (y) [x, y] = [y, x % y]; return (a / x) * b; }, 1n);

/** `hhi`: the sum of the squared shares, from 0 for many small holdings to 10000 for a single one. */
export function concentration(values: readonly Exact[], limit: Exact): { largest: Exact; hhi: Exact; aboveLimit: bigint } {
  needs(values.length > 0 && notNegative(...values), 'a portfolio needs values, and none below zero'); needs(notNegative(limit) && compare(limit, ONE) <= 0, 'a limit is a share');
  const all = add(...values), shares = values.map((v) => share(v, all));
  return { largest: shares.reduce((a, b) => (compare(a, b) >= 0 ? a : b)), hhi: mul(add(...shares.map((s) => mul(s, s))), exact(10_000)), aboveLimit: BigInt(shares.filter((s) => compare(s, limit) > 0).length) };
}
/** Money that came back and value on paper are never one number without the other beside it. */
export function dealMultiple(o: { invested: Exact; realized: Exact; unrealized: Exact }): { realizedMultiple: Exact; totalMultiple: Exact } {
  needs(positive(o.invested) && notNegative(o.realized, o.unrealized), 'a multiple needs an investment, and no part below zero');
  return { realizedMultiple: div(o.realized, o.invested), totalMultiple: div(add(o.realized, o.unrealized), o.invested) };
}
/** Net burn is the monthly average of the period. The cash is the one at its end. */
export function runway(o: { cash: Exact; costs: readonly Exact[]; income: readonly Exact[]; months: number }): { netBurn: Exact; months: Exact } {
  needs(Number.isSafeInteger(o.months) && o.months > 0 && notNegative(o.cash, ...o.costs, ...o.income), 'a runway needs whole months, and no part below zero');
  const netBurn = div(sub(add(...o.costs), add(...o.income)), exact(o.months)); needs(positive(netBurn), 'nothing is burned, so there is no runway');
  return { netBurn, months: div(o.cash, netBurn) };
}
/** Lifetime value is the simple form: contribution divided by churn. It assumes that churn stays as it is. */
export function unitEconomics(o: { acquisitionCosts: Exact; newCustomers: Exact; revenuePerCustomer: Exact; grossMargin: Exact; churn: Exact }): { cac: Exact; contribution: Exact; paybackMonths: Exact; ltv: Exact; ltvToCac: Exact } {
  needs(positive(o.acquisitionCosts) && positive(o.newCustomers) && whole(o.newCustomers) && positive(o.revenuePerCustomer), 'unit economics need costs, whole customers and revenue'); needs(positive(o.grossMargin) && compare(o.grossMargin, ONE) <= 0 && positive(o.churn) && compare(o.churn, ONE) <= 0, 'margin and churn are shares above zero');
  const cac = div(o.acquisitionCosts, o.newCustomers), contribution = mul(o.revenuePerCustomer, o.grossMargin), ltv = div(contribution, o.churn);
  return { cac, contribution, paybackMonths: div(cac, contribution), ltv, ltvToCac: div(ltv, cac) };
}
export function assessment(o: { revenue: Exact; previousRevenue: Exact; costOfRevenue: Exact }): { growth: Exact; grossMargin: Exact } {
  needs(positive(o.previousRevenue) && positive(o.revenue) && notNegative(o.costOfRevenue), 'growth needs revenue in both periods');
  return { growth: sub(div(o.revenue, o.previousRevenue), ONE), grossMargin: div(sub(o.revenue, o.costOfRevenue), o.revenue) };
}
export type Safe = { holder: string; amount: Exact; /** The post-money valuation cap. */ cap: Exact };
export const SETTLEMENT_CONVENTION = 'axal.whole-share-hypothetical/1';
export type Consideration = { holder: string; requested: Exact; price: Exact; issued: bigint; represented: Exact; residual: Exact };
export type RoundSettlement = {
  convention: typeof SETTLEMENT_CONVENTION; status: 'hypothetical_unapproved'; cashReceived: 'not_verified';
  investor: Consideration; safes: Consideration[]; requestedPostMoney: Exact; representedPostMoney: Exact;
  idealTotalShares: Exact; unissuedShares: Exact; poolUnissuedShares: Exact;
};
export type CapTable = {
  postMoney: Exact; price: Exact; newShares: bigint; poolIncrease: bigint; total: bigint;
  shares: Record<string,bigint>; parts: Record<string,Exact>; idealParts: Record<string,Exact>; settlement: RoundSettlement;
};
/**
 * One priced round. Holders and the pool are fully diluted. Post-money SAFEs convert first: each owns amount / cap of everything before
 * the new money, without the increase of the pool. The increase dilutes everybody except the new investor. Whole shares, rounded down.
 * One holder can have several SAFEs, and shares as well. A round below a cap is refused, because other terms would decide there. The
 * register has no place for a discount or for interest, so such a contract must not be registered as a plain SAFE.
 */
export function pricedRound(o: { holders: Readonly<Record<string, Exact>>; pool: Exact; preMoney: Exact; investment: Exact; /** Share of the pool after the round. Null: unchanged. */ poolTarget: Exact | null; safes: readonly Safe[]; investor?: string }): CapTable {
  needs(Object.keys(o).every(k=>['holders','pool','preMoney','investment','poolTarget','safes','investor'].includes(k)) && o.safes.every(s=>Object.keys(s).every(k=>['holder','amount','cap'].includes(k))), 'unsupported financing terms');
  const held = Object.values(o.holders), investor = o.investor ?? 'new investor', target = o.poolTarget ?? ZERO;
  needs(held.length > 0 && held.every((h) => positive(h) && whole(h)) && notNegative(o.pool) && whole(o.pool), 'a cap table needs whole shares'); needs(positive(o.preMoney) && positive(o.investment), 'a round needs a valuation and an investment');
  const names = [...Object.keys(o.holders), ...o.safes.map((s) => s.holder)]; needs(!names.includes(investor) && !names.includes('pool'), 'a holder has the name of the investor or the pool');
  needs(o.safes.every((s) => positive(s.amount) && positive(s.cap)), 'a SAFE needs an amount and a cap');
  const promised = add(...o.safes.map((s) => div(s.amount, s.cap))); needs(compare(promised, ONE) < 0, 'the SAFEs own everything');
  const before = div(add(...held, o.pool), sub(ONE, promised)), postMoney = add(o.preMoney, o.investment), kept = sub(ONE, div(o.investment, postMoney));
  // pool + x = target * (before + x) / kept
  const part = div(target, kept); needs(compare(part, ONE) < 0 && compare(target, ZERO) >= 0, 'the pool leaves nothing for the others');
  const wanted = div(sub(mul(part, before), o.pool), sub(ONE, part)), increase = positive(wanted) ? wanted : ZERO, price = div(o.preMoney, add(before, increase));
  needs(o.safes.every((s) => compare(div(s.cap, before), price) <= 0), 'the round is priced below a cap, so the SAFE converts on other terms');
  const all = div(add(before, increase), kept);
  const shares = new Map<string,bigint>(), ideal = new Map<string,Exact>();
  const give = (name:string, count:Exact):void => {
    shares.set(name,(shares.get(name) ?? 0n) + floor(count));
    ideal.set(name,add(ideal.get(name) ?? ZERO,div(count,all)));
  };
  for(const [name,h] of Object.entries(o.holders).sort(([a],[b])=>a<b?-1:a>b?1:0)) give(name,h);
  const safes = [...o.safes].sort((a,b)=>a.holder<b.holder?-1:a.holder>b.holder?1:compare(a.cap,b.cap)||compare(a.amount,b.amount));
  const allocations:Consideration[] = safes.map(s=>{
    const price = div(s.cap,before), count = div(s.amount,price), issued = floor(count), represented = mul(exact(issued),price);
    give(s.holder,count);
    return {holder:s.holder,requested:s.amount,price,issued,represented,residual:sub(s.amount,represented)};
  });
  const poolIncrease = floor(increase); give('pool',add(o.pool,increase));
  const bought = div(o.investment,price), newShares = floor(bought); give(investor,bought);
  const total = [...shares.values()].reduce((a,b)=>a+b,0n), represented = mul(exact(newShares),price);
  return {
    postMoney,price,newShares,poolIncrease,total,shares:Object.fromEntries(shares),
    parts:Object.fromEntries([...shares].map(([name,n])=>[name,exact(n,total)])), idealParts:Object.fromEntries(ideal),
    settlement:{convention:SETTLEMENT_CONVENTION,status:'hypothetical_unapproved',cashReceived:'not_verified',
      investor:{holder:investor,requested:o.investment,price,issued:newShares,represented,residual:sub(o.investment,represented)},
      safes:allocations,requestedPostMoney:postMoney,representedPostMoney:add(o.preMoney,represented),
      idealTotalShares:all,unissuedShares:sub(all,exact(total)),poolUnissuedShares:sub(increase,exact(poolIncrease))},
  };
}
