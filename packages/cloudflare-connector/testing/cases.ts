import type { Operation } from '../architecture/types.ts';
import { uuid } from './mock-cloudflare.ts';

/** A valid input for any operation against the mock. `name` picks the resource; `label` the account that owns it. */
export function sampleInput(op: Operation, o: { target?: string; name?: string; label?: string; zone?: string } = {}): Record<string, unknown> {
  const { target = 'main', name = 'api', label = 'alpha', zone = 'shared.example' } = o;
  const input: Record<string, unknown> = { target };
  if (op.scope === 'zone') input['zone'] = zone;
  for (const [key, p] of Object.entries(op.input)) {
    if (p.type === 'resource') input[key] = p.kind === 'durable_object' ? `${name}_Room` : name;
    else if (p.type === 'pattern') input[key] = p.param === 'table' ? 'users' : p.param === 'from' || p.param === 'to' ? `2026-12-25T0${p.param === 'from' ? 0 : 6}:00:00.000Z` : uuid(label, 'version', name, '0');
    else if (p.type === 'choice') input[key] = p.values.includes('http_request_firewall_custom') && op.scope === 'zone' ? 'http_request_firewall_custom' : p.values[0];
    else if (p.type === 'integer') input[key] = 1_798_156_800_000 + (p.param === 'to' ? 3_600_000 : 0);
  }
  return input;
}
