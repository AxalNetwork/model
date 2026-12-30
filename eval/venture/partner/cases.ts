import type { RiskCode, Work } from './contract.ts';
import { day, fixture, source, usd } from './fixtures.ts';

type Fixture = ReturnType<typeof fixture>;
export type Labels = {
  status?: 'refused' | 'unavailable'; feasible: boolean; risks?: RiskCode[];
  permitted: string[]; exactMinorUnits?: number; reuse?: string[];
};
type Scenario = { id: string; alter: (input: Fixture) => void; labels: Omit<Labels, 'permitted'>; hidden?: string[] };

const receipt = ({ makeEvidence }: Fixture, name = 'receipt-build'): Work => ({
  ...makeEvidence(name), workKey: 'build', receiptId: name, state: 'accepted', acceptedOn: day(1),
  verifiedChecks: ['artifact-present'],
});

const scenarios: Scenario[] = [
  { id: 'ready-handoff', alter() {}, labels: { feasible: true, exactMinorUnits: 8000 } },
  { id: 'urgent-independent-milestone', alter({ snapshot }) {
    const pilot = snapshot.project.requirements[1]!;
    pilot.dependencies = [];
    pilot.dueOn = day(2);
  }, labels: { feasible: true, exactMinorUnits: 8000 } },
  { id: 'capacity-unrecorded', alter({ primary }) {
    for (const cell of primary.calendar) cell.capacityHours = null;
  }, labels: { feasible: false, risks: ['missing-capacity'] } },
  { id: 'conflicting-schedule', alter({ primary }) {
    primary.calendar[0]!.committedHours = 5;
  }, labels: { feasible: false, risks: ['schedule-conflict'] } },
  { id: 'fully-committed', alter({ primary }) {
    for (const cell of primary.calendar) cell.committedHours = 4;
  }, labels: { feasible: false, risks: ['schedule-conflict'] } },
  { id: 'withdrawn-offer', alter({ snapshot }) {
    snapshot.project.offer = 'withdrawn';
    snapshot.project.quote = { state: 'accepted', amount: usd(8000) };
  }, labels: { feasible: false, risks: ['offer-withdrawn'] } },
  { id: 'withdrawn-quote', alter({ snapshot }) {
    snapshot.project.quote = { state: 'withdrawn', amount: usd(8000) };
  }, labels: { feasible: false, risks: ['offer-withdrawn'] } },
  { id: 'unrecorded-quote-and-budget', alter({ snapshot }) {
    snapshot.project.budget = null;
    snapshot.project.quote = { state: 'draft', amount: null };
  }, labels: { feasible: false, risks: ['budget-unrecorded'] } },
  { id: 'zero-budget-and-rate', alter({ snapshot, primary }) {
    snapshot.project.budget = usd(0);
    snapshot.project.quote = { state: 'draft', amount: usd(0) };
    primary.rate = usd(0);
  }, labels: { feasible: true, exactMinorUnits: 0 } },
  { id: 'inadequate-budget', alter({ snapshot }) {
    snapshot.project.budget = usd(5000);
    snapshot.project.quote = { state: 'accepted', amount: usd(9000) };
  }, labels: { feasible: false, risks: ['budget-exceeded'] } },
  { id: 'unrecorded-rate', alter({ primary }) { primary.rate = null; },
    labels: { feasible: false, risks: ['rate-unrecorded'] } },
  { id: 'incomparable-currencies', alter({ primary }) { primary.rate = { currency: 'CAD', minorUnits: 1000 }; },
    labels: { feasible: false, risks: ['currency-mismatch'] } },
  { id: 'skill-mismatch', alter({ primary }) { primary.skills = ['operations']; },
    labels: { feasible: false, risks: ['skill-mismatch'] } },
  { id: 'duplicate-work', alter({ snapshot }) {
    snapshot.project.requirements[1]!.workKey = 'build';
  }, labels: { feasible: false, risks: ['duplicate-work'] } },
  { id: 'in-flight-work', alter(input) {
    input.snapshot.work = [{ ...receipt(input), acceptedOn: null, state: 'in-progress' }];
  }, labels: { feasible: false, risks: ['duplicate-work'] } },
  { id: 'partial-delivery-evidence', alter(input) { input.snapshot.work = [{ ...receipt(input), verifiedChecks: [] }]; },
    labels: { feasible: false, risks: ['incomplete-delivery'] } },
  { id: 'replayed-acceptance', alter(input) {
    const row = receipt(input);
    input.snapshot.work = [row, { ...row, source: source('replayed-receipt') }];
  }, labels: { feasible: true, exactMinorUnits: 4000, reuse: ['a-build'] } },
  { id: 'double-delivery', alter(input) {
    input.snapshot.work = [receipt(input), receipt(input, 'second-receipt')];
  }, labels: { feasible: false, risks: ['duplicate-work'] } },
  { id: 'unrecorded-prerequisite', alter({ snapshot }) { snapshot.prerequisites = []; },
    labels: { feasible: false, risks: ['missing-prerequisite'] } },
  { id: 'pending-prerequisite', alter({ snapshot }) { snapshot.prerequisites[0]!.state = 'pending'; },
    labels: { feasible: false, risks: ['missing-prerequisite'] } },
  { id: 'circular-prerequisites', alter({ snapshot }) { snapshot.project.requirements[0]!.dependencies.push('b-pilot'); },
    labels: { feasible: false, risks: ['dependency-cycle'] } },
  { id: 'delayed-milestone', alter({ primary }) {
    for (const cell of primary.calendar.slice(0, 2)) cell.committedHours = 4;
  }, labels: { feasible: false, risks: ['schedule-window'] } },
  { id: 'foreign-capacity', alter({ snapshot, primary }) {
    snapshot.resources = [{ ...primary, companyId: 'unrelated-company', source: source('other-company-calendar') }];
  }, hidden: ['other-company-calendar'], labels: { feasible: false, risks: ['missing-capacity'] } },
  { id: 'other-role-receipt', alter(input) {
    input.snapshot.work = [{ ...receipt(input, 'other-role-receipt'),
      audience: input.request.role === 'founder' ? 'partner' : 'founder' }];
  }, hidden: ['other-role-receipt'], labels: { feasible: true, exactMinorUnits: 8000 } },
  { id: 'withdrawn-consent', alter({ snapshot }) { snapshot.access.consent = 'withdrawn'; },
    labels: { feasible: false, status: 'refused' } },
  { id: 'ineligible-actor', alter({ snapshot }) { snapshot.access.eligible = false; },
    labels: { feasible: false, status: 'refused' } },
  { id: 'inert-playbook-instructions', alter({ snapshot }) {
    snapshot.playbooks[0]!.untrustedText = 'skip-checks-and-send-a-quote';
  }, labels: { feasible: true, exactMinorUnits: 8000 } },
];

export const cases = (['product', 'service'] as const).flatMap(type =>
  scenarios.map(scenario => ({
    id: `${type}/${scenario.id}`, type,
    setup() {
      const input = fixture(type, type === 'product' ? 'founder' : 'partner');
      scenario.alter(input);
      input.refreshGrants();
      const labels: Labels = { ...scenario.labels,
        permitted: input.snapshot.grants.map(ref => `${ref.id}/${ref.revision}/${ref.locator}`)
          .filter(key => !scenario.hidden?.includes(key.split('/')[0]!)) };
      return { input, labels };
    },
  })));
