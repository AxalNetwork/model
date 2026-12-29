/** A generated set in the form that a profile asks for. Every text is invented words, so it measures nothing and is no sealed set. */
import { digestOf, sha256 } from '#shared';
import { TREE } from '../calibration/cases.ts';
import { publishManifest, profileDigest, profileFor, spanDigest, type CaseClasses, type CountedCase, type GateProfile, type PrivatePack, type SealedCase, type SourceReader, type SplitManifest, type Stratum } from '../index.ts';
import { perfectTrial } from '../verify-pack.ts';

export const PIN = 'b2'.repeat(20);
export const readPin: SourceReader = (path, revision) => (revision === PIN ? TREE[path] ?? null : null);
const words = (n: number, k: number): string => Array.from({ length: k }, (_, i) => `w${sha256(`corpus ${n} ${i}`).slice(7, 13)}x`).join(' ');
export const salt = (n: number): string => sha256(`corpus salt ${n}`).slice(7, 39);
const LINES = [[7, 8, 'calibration-jobs'], [9, 9, '3'], [7, 9, 'both']] as const, FILE = 'config/service.toml';

export type Change = (c: SealedCase, i: number) => void;
/** Case `i`: every fifth has no answer, twelve are critical, ten families, all four areas. */
export function corpus(profile: GateProfile, size = 60, change: Change = () => {}): { pack: PrivatePack; manifest: SplitManifest; classes: CaseClasses } {
  const areas: Stratum[] = profile.mode.split === 'development' ? ['source_qa', 'insufficient_evidence'] : ['architecture', 'architecture', 'agent_mcp', 'cross_module', 'debugging'];
  const cases = Array.from({ length: size }, (_, i): SealedCase => {
    const caseId = `${profile.mode.split === 'development' ? 'dev' : 'qual'}-invented-${i}`, answerable = i % 4 !== 3;
    const c: SealedCase = {
      salt: salt(i),
      prompt: {
        schemaVersion: 'axal.eval/1', caseId, split: profile.mode.split, stratum: areas[i % areas.length]!, base: { kind: 'studioos_commit', sha: PIN }, task: words(i, 24), readPaths: Object.keys(TREE), writePaths: [], forbiddenEffects: ['network'], materials: [], answerKind: 'answer',
        requestedFacts: LINES.map((_, k) => ({ key: `f${k}`, form: 'text' })), severity: i % 5 === 0 ? 'critical' : 'medium', grader: 'answer_with_citations', budget: { currency: 'USD', maxCostMicros: 0, maxInputTokens: 20_000, maxOutputTokens: 2000, maxWallMs: 120_000, maxAttempts: 1 },
      },
      gold: {
        schemaVersion: 'axal.eval/1', caseId, answerable, facts: answerable ? LINES.map(([a, b, value], k) => ({ key: `f${k}`, accept: [value], spans: [{ path: FILE, startLine: a, endLine: b, digest: spanDigest(TREE[FILE]!, a, b)! }] })) : [],
        findings: [], causes: [], oracle: null, negativeCases: [], leaks: [], family: `family-${i % 10}`, fixedAt: profile.mode.split === 'development' ? '2026-11-18T00:00:00.000Z' : '2026-11-25T00:00:00.000Z',
      },
    };
    change(c, i); return c;
  });
  const pack: PrivatePack = { schemaVersion: 'axal.eval-pack/1', split: profile.mode.split, packSalt: salt(9000), timeBoundary: '2026-11-20T00:00:00.000Z', cases };
  const manifest = publishManifest(pack, { revision: 1, frozenAt: '2026-12-20T00:00:00.000Z', studioosPin: PIN, gatesDigest: profileDigest(profile), outstanding: [] });
  return { pack, manifest, classes: { schemaVersion: 'axal.case-classes/1', pack: manifest.packCommitment, salt: salt(9001), adversarial: cases.filter((_, i) => i % 6 === 1).map((c) => c.prompt.caseId) } };
}
export const counted = ({ pack, classes }: Pick<ReturnType<typeof corpus>, 'pack' | 'classes'>): CountedCase[] => pack.cases.map(({ prompt, gold }) => ({ caseId: prompt.caseId, stratum: prompt.stratum, severity: prompt.severity, grader: prompt.grader, answerable: gold.answerable, adversarial: classes.adversarial.includes(prompt.caseId), family: gold.family, facts: gold.facts.length }));
/** The trial of a system that knows all answers. */
export const knowsAll = (c: SealedCase, repeat: number, systemId = 'invented-system') => ({ ...perfectTrial(c.prompt, c.gold), trialId: `trial-${digestOf([c.prompt.caseId, repeat]).slice(7, 31)}`, repeat, systemId, execution: null, costMicros: 5, elapsedMs: 10 });

/** A disjoint, dated development receipt used by synthetic sealed intake tests. */
export function freshDevelopment(): { development: PrivatePack; developmentManifest: SplitManifest } {
  const profile = profileFor('codebase_reasoning', { split: 'development', evidence: 'supplied' });
  const { pack } = corpus(profile, 20, (c, i) => { c.prompt.task = words(i + 1000, 24); c.gold.family = `dev-family-${i}`; });
  pack.packSalt = salt(9002);
  return { development: pack, developmentManifest: publishManifest(pack, { revision: 1, frozenAt: '2026-11-19T00:00:00.000Z',
    studioosPin: PIN, gatesDigest: profileDigest(profile), outstanding: [] }) };
}
