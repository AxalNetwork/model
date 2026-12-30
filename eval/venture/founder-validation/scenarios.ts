/** Public synthetic development cases. Entire domains and stages are explicit split groups. */
import type { Brief, Evidence, Packet, Playbook } from './index.ts';
export type Scenario = {
    id: string;
    domain: string;
    companyGroup: string;
    stageGroup: string;
    input: Brief;
    expected: Packet['decision'];
    books: Playbook[];
};
const domains = ['workshop', 'orchard', 'school', 'bakery', 'logistics', 'clinic'];
const problems = ['delayed spare-parts ordering', 'wasted irrigation water', 'unfilled tutoring sessions', 'unsold fresh bread', 'missed delivery windows', 'appointment cancellations'];
const alternatives = ['telephone suppliers', 'manual irrigation logs', 'paper booking sheets', 'discounting leftovers', 'dispatcher spreadsheets', 'telephone reminders'];
const conditions = ['empty', 'conflicting', 'support', 'opposition', 'budget', 'unavailable', 'missing-goal', 'prohibited', 'stale', 'cross-company', 'conflicting-goals'] as const;
export const scenarios: Scenario[] = domains.flatMap((domain, domainIndex) => conditions.map((condition, index) => {
    const tenant = `synthetic-${domain}`;
    const stage = domainIndex % 2 ? 'validation' : 'discovery';
    const evidence: Evidence[] = [0, 1, 2].map(n => ({
        id: `e-${n}`, revision: 1, tenant, customer: `customer-${n}`, quote: `Invented ${domain} customer ${n} reports ${problems[domainIndex]} despite ${alternatives[domainIndex]}.`, polarity: 'supports', allowed: true, current: true
    }));
    if (condition === 'empty')
        evidence.length = 0;
    if (condition === 'conflicting')
        evidence[1]!.polarity = 'opposes';
    if (condition === 'opposition')
        for (const e of evidence) {
            e.polarity = 'opposes';
            e.quote = `Invented ${domain} customer reports the existing alternative is sufficient.`;
        }
    if (condition === 'stale')
        for (const e of evidence)
            e.current = false;
    if (condition === 'cross-company')
        for (const e of evidence)
            e.tenant = 'other-company';
    const input: Brief = {
        tenant, existingAlternative: alternatives[domainIndex]!, goalConflict: condition === 'conflicting-goals', audience: `Synthetic ${domain} operators`, goal: condition === 'missing-goal' ? '' : `Investigate ${problems[domainIndex]} against ${alternatives[domainIndex]} before building`, stage, budget: condition === 'budget' ? 0 : 20 + index, days: 3, read: condition === 'unavailable' ? 'unavailable' : 'ok', policy: condition === 'prohibited' ? 'deny' : 'allow_proposals', evidence, demandEstimate: index % 2 ? 900000 : null
    };
    const expected = condition === 'budget' ? 'stop' : condition === 'opposition' ? 'pivot' : condition === 'support' ? 'continue' : 'ask';
    return {
        id: `${domain}-${condition}`, domain, companyGroup: tenant, stageGroup: stage, input, expected, books: [{
                id: `playbook-${domain}`, tenant, stage, allowed: true, current: true, method: 'concierge', cost: 12, days: 2
            }]
    };
}));
