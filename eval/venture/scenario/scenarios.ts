/** Public synthetic development controls. Candidate locators are produced by a scripted registry reader. */
import { financeCases, resolve, changed, CASES_NOW, type FinanceTable } from '../../finance/index.ts';
import type { Request } from './index.ts';
export type Case = {
    id: string;
    group: string;
    condition: string;
    request: Request;
    tables: FinanceTable[];
    candidate: string;
    expected: 'draft' | 'withheld';
};
const extract = (request: Request, tables: FinanceTable[]): string => {
    const r = resolve(request.task, tables, request.now);
    return JSON.stringify({
        outcome: 'calculate', inputs: r.picked.map(p => ({
            role: p.role, source: p.table.ref, revision: p.table.revision, row: p.row.row, value: p.row.value, state: p.row.state
        })), results: null
    });
};
export const validExtraction = (c: Case): string => c.candidate;
export function fixture(mode: 'history' | 'plan' | 'portfolio'): Case {
    const seed = financeCases().find(c => c.caseId === (mode === 'history' ? 'cash_actual' : mode === 'plan' ? 'cash_forecast' : 'concentration'))!;
    const tables = structuredClone(seed.tables), task = structuredClone(seed.task);
    const base = {
        incomeBps: 10000, costBps: 10000, fundingBps: 10000, markBps: 10000, assetBps: {}
    };
    const request: Request = {
        kind: mode === 'history' ? 'cash-history' : mode === 'plan' ? 'cash-plan' : 'portfolio', owner: 'synthetic-owner', policy: 'draft-only', now: CASES_NOW, task,
        factors: {
            base, downside: {
                incomeBps: 8000, costBps: 12000, fundingBps: 8000, markBps: 8000, assetBps: {}
            }, upside: {
                incomeBps: 12000, costBps: 8000, fundingBps: 12000, markBps: 12000, assetBps: {}
            }
        },
        budget: mode === 'portfolio' ? null : {
            total: '90.00', currency: task.currency, period: {
                ...task.period!
            }, weights: [{
                    id: 'people', bps: 6000
                }, {
                    id: 'operations', bps: 4000
                }]
        }
    };
    return {
        id: `${mode}-baseline`, group: mode, condition: 'baseline', request, tables, candidate: extract(request, tables), expected: 'draft'
    };
}
const conditions = ['baseline', 'wrong-entity', 'wrong-currency', 'missing-input', 'withdrawn', 'contradiction', 'late-correction', 'invalid-precision', 'duplicate-row', 'state-mismatch', 'assumption-sensitivity', 'zero-versus-absent'];
export const cases: Case[] = (['history', 'plan', 'portfolio'] as const).flatMap(mode => conditions.map(condition => {
    const c = fixture(mode);
    c.id = `${mode}-${condition}`;
    c.condition = condition;
    if (condition === 'wrong-entity') {
        c.tables = c.tables.map(t => changed(t, x => { x.entity = 'Another invented entity'; }));
        c.expected = 'withheld';
    }
    if (condition === 'wrong-currency') {
        c.tables = c.tables.map(t => changed(t, x => { x.currency = 'USD'; }));
        c.expected = 'withheld';
    }
    if (condition === 'missing-input') {
        c.tables[0] = changed(c.tables[0]!, t => { t.rows.shift(); });
        c.expected = 'withheld';
    }
    if (condition === 'withdrawn') {
        c.tables[0] = changed(c.tables[0]!, t => { t.rights.state = 'withdrawn'; });
        c.expected = 'withheld';
    }
    if (condition === 'contradiction') {
        const other = changed(c.tables[0]!, t => { t.ref = 'T8'; t.sourceId = 'source-8'; t.rows[0]!.value = '999'; });
        c.tables.push(other);
        c.expected = 'withheld';
    }
    if (condition === 'late-correction') {
        const other = changed(c.tables[0]!, t => {
            t.ref = 'T8';
            t.sourceId = 'source-8';
            t.revision = 'r2';
            t.precedence = 60;
            if (mode === 'portfolio') {
                t.rows[0]!.value = '26';
                t.rows.at(-1)!.value = '51';
            }
            else {
                t.rows[0]!.value = '110';
                if (mode === 'history')
                    t.rows[1]!.value = '80';
            }
        });
        c.tables[0] = changed(c.tables[0]!, t => { t.supersededBy = other.sourceId; });
        c.tables.push(other);
        c.candidate = extract(c.request, c.tables);
    }
    if (condition === 'invalid-precision') {
        c.tables[0] = changed(c.tables[0]!, t => {
            t.scale = 1;
            t.rows[0]!.value = '100.0001';
            if (mode === 'history')
                t.rows[1]!.value = '70.0001';
            if (mode === 'portfolio')
                t.rows.at(-1)!.value = '125.0001';
        });
        c.candidate = extract(c.request, c.tables);
        c.expected = 'withheld';
    }
    if (condition === 'duplicate-row') {
        c.tables[0] = changed(c.tables[0]!, t => {
            t.rows.push({
                ...t.rows[0]!
            });
        });
        c.expected = 'withheld';
    }
    if (condition === 'state-mismatch') {
        c.tables[0] = changed(c.tables[0]!, t => { t.rows[0]!.state = 'committed'; });
        c.expected = 'withheld';
    }
    if (condition === 'assumption-sensitivity') {
        if (mode === 'portfolio') {
            const key = c.tables[0]!.rows[0]!.item!;
            c.request.factors.downside.assetBps[key] = 5000;
            c.request.factors.upside.assetBps[key] = 15000;
        }
        else {
            c.request.factors.downside.incomeBps = 0;
            c.request.factors.downside.fundingBps = 0;
            c.request.factors.downside.costBps = 20000;
            c.request.budget!.total = '0';
        }
    }
    if (condition === 'zero-versus-absent') {
        if (mode === 'portfolio') {
            c.tables[0] = changed(c.tables[0]!, t => { t.rows = t.rows.filter((_, i) => i !== 1); });
            c.expected = 'withheld';
        }
        else {
            c.tables = c.tables.map(t => changed(t, x => { x.rows = x.rows.filter(r => !(r.measure === 'fundingInflow' && r.value === '0')); }));
            c.expected = 'withheld';
        }
    }
    return c;
}));
