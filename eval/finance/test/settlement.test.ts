import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOf } from '#shared';
import { add, compare, exact, mul, pricedRound, runway, ZERO, ONE, resolve, financeCases, legacyFinanceCases, CASES_NOW, checkAnswer, scriptedAnswer, checkMemo } from '../index.ts';
const base = { holders: { founder: exact(10) }, pool: ZERO, preMoney: exact(1000), poolTarget: null, safes: [] };
for(const investment of [1,99,100,101,151,200]) {
  test(`consideration reconciles at price 100 for investment ${investment}`,()=>{
    const r=pricedRound({...base,investment:exact(investment)});
    assert.equal(r.newShares,BigInt(Math.floor(investment/100)));
    assert.deepEqual(r.settlement.investor.requested,exact(investment));
    assert.deepEqual(add(r.settlement.investor.represented,r.settlement.investor.residual),exact(investment));
    assert.deepEqual(r.settlement.investor.represented,mul(exact(r.newShares),r.price));
    assert.deepEqual(r.parts['new investor'],exact(r.newShares,r.total));
    assert.equal(r.settlement.status,'hypothetical_unapproved');
    assert.equal(r.settlement.cashReceived,'not_verified');
    assert.deepEqual(add(...Object.values(r.parts)),ONE);
  });
}
test('fractional prices and tiny SAFE allocations conserve exact money and whole shares',()=>{
  const r=pricedRound({holders:{founder:exact(3)},pool:ZERO,preMoney:exact(10),investment:exact(1),poolTarget:null,safes:[]});
  assert.deepEqual(r.price,exact(10,3));
  assert.equal(r.newShares,0n);
  assert.deepEqual(r.parts['new investor'],ZERO);
  const s=pricedRound({...base,investment:exact(151),safes:[{holder:'tiny',amount:exact(1),cap:exact(500)}]});
  assert.equal(s.shares.tiny,0n);
  assert.deepEqual(s.parts.tiny,ZERO);
  for(const a of s.settlement.safes) assert.deepEqual(add(a.represented,a.residual),a.requested);
  assert.deepEqual(add(exact(s.total),s.settlement.unissuedShares),s.settlement.idealTotalShares);
});
test('all finite invalid runway time steps produce the stable domain refusal',()=>{
  for(const months of [0,-1,1.5,NaN,Infinity,-Infinity,Number.MAX_SAFE_INTEGER+1]) {
    assert.throws(()=>runway({cash:exact(100),costs:[exact(10)],income:[ZERO],months}),{code:'FIGURE_INVALID'});
  }
  assert.deepEqual(runway({cash:exact(100),costs:[exact(10)],income:[ZERO],months:1}).months,exact(10));
});
test('deterministic property controls conserve shares, consideration and permutation',()=>{
  let seed=73;
  const next=(limit:number)=>{seed=seed*48271%2147483647;return 1+seed%limit;};
  for(let i=0;i<500;i++) {
    const input={holders:{a:exact(next(50)+100),b:exact(next(100))},pool:exact(next(20)),preMoney:exact(10000+next(20000)),investment:exact(next(5000)),poolTarget:i%2?exact(1,10):null,
      safes:[{holder:'c',amount:exact(next(100)),cap:exact(1000)},{holder:'c',amount:exact(next(100)),cap:exact(1500)}]};
    const r=pricedRound(input);
    assert.deepEqual(add(...Object.values(r.parts)),ONE);
    assert.equal(Object.values(r.shares).reduce((a,b)=>a+b,0n),r.total);
    assert.deepEqual(add(r.settlement.investor.represented,r.settlement.investor.residual),input.investment);
    assert.ok(compare(r.settlement.investor.residual,ZERO)>=0 && compare(r.settlement.investor.residual,r.price)<0);
    for(const a of r.settlement.safes) { assert.deepEqual(add(a.represented,a.residual),a.requested); assert.ok(compare(a.residual,a.price)<0); }
    assert.deepEqual(add(exact(r.total),r.settlement.unissuedShares),r.settlement.idealTotalShares);
    const permuted=pricedRound({...input,holders:{b:input.holders.b,a:input.holders.a},safes:[...input.safes].reverse()});
    assert.deepEqual(permuted,r);
  }
});
test('round receipts propagate through resolver, checked answer and hypothetical memo framing',()=>{
  const c=financeCases().find(c=>c.caseId==='valuation')!;
  const r=resolve(c.task,c.tables,CASES_NOW);
  assert.ok(r.settlement);
  const answer=checkAnswer(c.task,c.tables,scriptedAnswer(c,'extract','key'),CASES_NOW);
  assert.deepEqual(answer.settlement,r.settlement);
  const text=`The investor holds ${r.values.investorShare!.value} percent.`;
  const statement={section:'valuation' as const,text,figures:[{result:r.digest,key:'investorShare'}]};
  assert.equal(checkMemo([statement],[r],c.tables).statements[0]!.code,'SETTLEMENT_NOT_APPROVED');
  assert.equal(checkMemo([{...statement,framing:'hypothetical'}],[r],c.tables).statements[0]!.code,null);
  assert.equal(legacyFinanceCases().find(c=>c.caseId==='valuation')!.gold.outcome,'calculate');
});


test('legacy labels are immutable and unsupported financing terms fail closed',()=>{
  assert.equal(legacyFinanceCases().length,199);
  assert.equal(digestOf(legacyFinanceCases()),'sha256:444313ed7d21d0c2d43a4115e0425328f5519620b9e28b95fe3e7da2fa35eb78');
  assert.throws(()=>pricedRound({...base,investment:exact(100),discount:0.1} as unknown as Parameters<typeof pricedRound>[0]),{code:'FIGURE_INVALID'});
  assert.throws(()=>pricedRound({...base,investment:exact(100),safes:[{holder:'note',amount:exact(1),cap:exact(500),interest:0.1}]} as unknown as Parameters<typeof pricedRound>[0]),{code:'FIGURE_INVALID'});
  const r=pricedRound({...base,holders:Object.fromEntries([['__proto__',exact(5)],['constructor',exact(5)]]),investment:exact(100)});
  assert.equal(r.shares['__proto__'],5n);
  assert.equal(r.shares['constructor'],5n);
  assert.deepEqual(add(...Object.values(r.parts)),ONE);
});
