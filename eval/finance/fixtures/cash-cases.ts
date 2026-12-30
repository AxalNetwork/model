/** Two small hand-calculated controls for the new resolver templates. */
import type { FinanceCase } from '../cases.ts';
import { table } from '../cases.ts';
import type { FinanceRow, FinanceTask } from '../register.ts';
import type { FinanceTemplateId } from '../resolve.ts';
export function cashBridgeCases(): FinanceCase[] {
    const entity = 'Invented Bridge Company';
    const build = (forecast: boolean): FinanceCase => {
        const from = forecast ? '2026-10-01' : '2026-07-01', to = forecast ? '2026-12-31' : '2026-09-30', opening = forecast ? '2026-09-30' : '2026-06-30';
        const rows: [
            string,
            string
        ][] = forecast ? [['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-30'], ['2026-12-01', '2026-12-31']] : [['2026-07-01', '2026-07-31'], ['2026-08-01', '2026-08-31'], ['2026-09-01', '2026-09-30']];
        const flowLines: Parameters<typeof table>[4] = rows.flatMap(([from, to], i) => [
            ['operatingIncome', 'Customer cash received or planned', '20', {
                    period: {
                        from, to
                    }
                }],
            ['operatingCosts', 'Operating cash outflow', '30', {
                    period: {
                        from, to
                    }
                }],
            ['fundingInflow', 'Funding cash received or explicitly planned', forecast && i === 1 ? '50' : '0', {
                    period: {
                        from, to
                    }
                }],
        ] as Parameters<typeof table>[4]);
        const task: FinanceTask<FinanceTemplateId> = {
            template: forecast ? 'cash.bridge.forecast' : 'cash.bridge.actual', entity, asOf: '2026-09-30', period: {
                from, to
            }, step: 'month', currency: 'EUR', maxAgeDays: 366
        };
        const bank = table(1, 'ledger', entity, 'Bank receipt', [['cash', 'Opening bank cash', '100', {
                    period: {
                        from: opening, to: opening
                    }
                }], ...forecast ? [] : [['cash', 'Closing bank cash', '70', {
                        period: {
                            from: to, to
                        }
                    }] as [
                    'cash',
                    string,
                    string,
                    Partial<FinanceRow>
                ]]]);
        const tables = forecast ? [bank, table(2, 'plan', entity, 'Explicit planning assumptions', flowLines)] : [table(1, 'ledger', entity, 'Complete monthly ledger', [...bank.rows.map(r => [r.measure, r.label, r.value, r] as Parameters<typeof table>[4][number]), ...flowLines])];
        const offset = forecast ? 0 : 2, ref = forecast ? 'T2' : 'T1';
        const inputs = [`opening T1 1`, ...forecast ? [] : ['closing T1 2'], ...rows.flatMap((_, i) => [`income ${ref} ${offset + i * 3 + 1}`, `costs ${ref} ${offset + i * 3 + 2}`, `funding ${ref} ${offset + i * 3 + 3}`])];
        return {
            caseId: forecast ? 'cash_forecast' : 'cash_actual', group: forecast ? 'cash_forecast' : 'cash_actual', change: 'none', task, tables,
            gold: {
                outcome: 'calculate', inputs, values: {
                    openingCash: '100', income: '60', costs: '90', funding: forecast ? '50' : '0', closingCash: forecast ? '120' : '70', ...forecast ? {
                        fundingGap: '0'
                    } : {}
                }
            }
        };
    };
    return [build(false), build(true)];
}
