/** Exact, JSON-safe proposed allocation receipts. Every fraction is authoritative over display rounding. */
import type { CapTable, Consideration, SETTLEMENT_CONVENTION } from './formulas.ts';
import {add,exact,floor,sub,type Exact } from './exact.ts';
export type Fraction = { numerator: string; denominator: string };
export type ConsiderationReceipt = { holder: string; requested: Fraction; price: Fraction; issued: string; represented: Fraction; residual: Fraction };
export type SettlementReceipt = {
  convention: typeof SETTLEMENT_CONVENTION; status: 'hypothetical_unapproved'; cashReceived: 'not_verified';
  investor: ConsiderationReceipt; safes: ConsiderationReceipt[];
  requestedPostMoney: Fraction; representedPostMoney: Fraction; idealTotalShares: Fraction; unissuedShares: Fraction; poolUnissuedShares: Fraction;
  displayPercentResidual: Fraction;
  issuedShares: Record<string,string>; issuedOwnership: Record<string,Fraction>; idealOwnership: Record<string,Fraction>;
};
const fraction=(x:Exact):Fraction=>({numerator:x.n.toString(),denominator:x.d.toString()});
const consideration=(x:Consideration):ConsiderationReceipt=>({holder:x.holder,requested:fraction(x.requested),price:fraction(x.price),issued:x.issued.toString(),represented:fraction(x.represented),residual:fraction(x.residual)});
export function settlementReceipt(table:CapTable):SettlementReceipt {
  const s=table.settlement;
  return {convention:s.convention,status:s.status,cashReceived:s.cashReceived,investor:consideration(s.investor),safes:s.safes.map(consideration),
    requestedPostMoney:fraction(s.requestedPostMoney),representedPostMoney:fraction(s.representedPostMoney),idealTotalShares:fraction(s.idealTotalShares),unissuedShares:fraction(s.unissuedShares),poolUnissuedShares:fraction(s.poolUnissuedShares),
    displayPercentResidual:fraction(sub(exact(100),add(...Object.values(table.parts).map(p=>exact(floor(exact(p.n*10000n,p.d)),100))))),
    issuedShares:Object.fromEntries(Object.entries(table.shares).map(([k,v])=>[k,v.toString()])),
    issuedOwnership:Object.fromEntries(Object.entries(table.parts).map(([k,v])=>[k,fraction(v)])),idealOwnership:Object.fromEntries(Object.entries(table.idealParts).map(([k,v])=>[k,fraction(v)]))};
}
