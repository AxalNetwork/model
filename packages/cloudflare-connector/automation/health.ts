import { resourceKey, type ResourceId, type Verdict } from './detect.ts';

/** One rule that has to be answered before a service may be called healthy. */
export type Required = ResourceId & { rule: string };
export type Health = {
  /** `degraded` needs one anomaly. `healthy` needs every required rule to be normal. Everything else is `unknown`. */
  state: 'healthy' | 'degraded' | 'unknown';
  problems: string[]; /** What was not answered, with the reason. Also filled when the service is degraded. */ open: string[];
};
/** The health of one service from its verdicts. A rule that nobody read counts as open, and so does an empty list of rules. */
export function healthOf(required: readonly Required[], verdicts: readonly Verdict[]): Health {
  const text = (r: Required): string => `${r.rule} of ${resourceKey(r)} (${r.environment})`;
  const problems: string[] = []; const open: string[] = required.length === 0 ? ['NOTHING_REQUIRED'] : [];
  for (const r of required) {
    const found = verdicts.filter((v) => v.rule === r.rule && resourceKey(v) === resourceKey(r) && v.environment === r.environment).sort((a, b) => (a.window.to < b.window.to ? 1 : -1)); const [newest] = found;
    if (!newest) open.push(`${text(r)}: NOT_READ`); else if (newest.state === 'anomaly') problems.push(`${text(r)}: ${newest.reason}`); else if (newest.state === 'unknown') open.push(`${text(r)}: ${newest.reason}`); else if (newest.contested.length > 0) open.push(`${text(r)}: EVIDENCE_CONFLICTS`);
  }
  return { state: problems.length > 0 ? 'degraded' : open.length > 0 ? 'unknown' : 'healthy', problems: problems.sort(), open: open.sort() };
}
