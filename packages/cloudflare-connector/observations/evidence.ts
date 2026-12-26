import type { EvidenceItem } from '../../../src/diagnosis/index.ts';
import type { Observation } from './observation.ts';

/** One observation as the evidence item that diagnosis (#20) already reads: codes, numbers and aliases only. */
export function toEvidence(o: Observation): EvidenceItem {
  const labels = Object.entries(o.labels).map(([k, v]) => ` ${k}=${v}`).join('');
  const value = o.value.state === 'observed' ? `${o.sampling.state === 'sampled' ? 'about ' : ''}${o.value.value} ${o.unit}` : `unknown (${o.value.reason})${o.value.lowerBound === null ? '' : `, at least ${o.value.lowerBound} ${o.unit}`}`;
  return { ref: `observation:${o.id}`, commit: null, statement: `${o.signal} ${o.metric}${labels} of ${o.resource.alias} (${o.resource.environment}) from ${o.window.from} to ${o.window.to}: ${value}`, sourceUrl: null };
}
