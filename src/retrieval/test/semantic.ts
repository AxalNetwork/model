import { fileURLToPath } from 'node:url';
import { digestOf } from '../../intake/index.ts';
import { arms, compareSearch, type Gauge } from '../compare.ts';
import { diagnose } from '../diagnose.ts';
import { OverlapReranker, TrigramEmbedder } from '../embed.ts';
import type { CaseSet } from '../evaluate.ts';
import { build, cases, corpus } from './corpus.ts';
import { archive, questions, SETS, studio } from './venture.ts';

const doc = (id: string, title: string, text: string) => ({ id, title, text, scope: 'venture' });
export const intentDocuments = [
  doc('activation', 'Larch founder objectives', 'Larch set its KPI at 480 activated workspaces by October 2026.'),
  doc('retention', 'Larch retention objective', 'Larch wants 85% of trial workspaces to renew after the trial.'),
  doc('mandate', 'Sable Fund strategy', 'The investment thesis of Sable Fund focuses on industrial electrification infrastructure.'),
  doc('fee', 'Sable Fund fees', 'Sable Fund charges an annual management fee of 1.8 percent.'),
  doc('recovery', 'Moraine backup recovery', 'The RPO for Moraine is 15 minutes. Its last restore opened the payroll report.'),
  doc('queue', 'Moraine retry control', 'Moraine forwards failed messages to its DLQ after seven attempts.'),
  doc('unrelated', 'External operations', 'Moraine sends a report to the payroll department each month.'),
];
export const intentCases: CaseSet = {
  name: 'Fictional intent and abbreviation development cases', corpus: 'synthetic', author: 'engineering', independentReviewer: null,
  cases: [
    { id: 'intent-kpi', question: 'What is the key performance indicator?', expect: ['activation'], contains: '480 activated', kind: 'acronym' },
    { id: 'intent-activation', question: 'What key performance indicator did Larch choose?', expect: ['activation'], contains: '480 activated', kind: 'everyday' },
    { id: 'intent-mandate', question: 'What is the mandate of Sable Fund?', expect: ['mandate'], contains: 'electrification infrastructure', kind: 'everyday' },
    { id: 'intent-recovery', question: 'What is the recovery point objective at Moraine?', expect: ['recovery'], contains: '15 minutes', kind: 'acronym' },
    { id: 'intent-queue', question: 'How many attempts before Moraine sends a message to the dead letter queue?', expect: ['queue'], contains: 'seven attempts', kind: 'acronym' },
    { id: 'intent-exact', question: 'What is the annual management fee at Sable Fund?', expect: ['fee'], contains: '1.8 percent', kind: 'exact' },
    { id: 'intent-other', question: 'What is the acquisition value of Elmgate?', expect: [], kind: 'unanswerable' },
  ],
};

async function run(withoutStandIns: boolean) {
  const sources = [
    ...SETS.map((name) => ({ name, set: questions(name), open: () => studio(name) })),
    { name: 'engineering', set: cases, open: () => build() },
    { name: 'intent', set: intentCases, open: () => archive(intentDocuments) },
  ];
  const gauge: Gauge = { clock: () => performance.now(), memory: process.memoryUsage.rss, sampleRss: process.memoryUsage.rss };
  const out = [];
  for (const { name, set, open } of sources) {
    const world = open();
    try {
      const models = withoutStandIns ? {} : { embedder: new TrigramEmbedder(), reranker: new OverlapReranker() };
      const list = arms(models, name === 'engineering' ? ['code'] : undefined);
      const measured = await compareSearch(set, world.options, list, gauge);
      const baselineStages = await diagnose(set, world.options, gauge.clock);
      out.push({ name, measured, baselineStages });
    } finally { world.store.close(); }
  }
  return { node: process.version, fixtures: digestOf({ cases: sources.map((s) => s.set), engineering: corpus, intent: intentDocuments }), out };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await run(process.argv.includes('--no-models')), null, 2));
}
