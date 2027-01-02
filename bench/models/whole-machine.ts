import { AxalError } from '#shared';
import type { HostMemory, ModelAdapter } from '../../src/inference/index.ts';

/**
 * Runs a measurement while no gateway of this computer may load a model, and refuses when one is loaded. Another
 * model beside it would change every number. `adapters` are all runtimes that the measurement uses.
 *
 * The computer stays charged when one of them does not end, or when this program is killed. Then a person has to look
 * and call `HostMemory.recover`.
 */
export async function onWholeMachine<T>(host: HostMemory, label: string, adapters: readonly ModelAdapter[], work: () => Promise<T>): Promise<T> {
  const ticket = host.whole(label, adapters.filter((a) => !a.managed));
  if (ticket === 'INSUFFICIENT_MEMORY') throw new AxalError('MODEL_BUSY', 'another model is loaded on this computer', { retryable: true });
  let completed = false;
  try { const result = await work(); completed = true; return result; } finally {
    const ended = await Promise.allSettled(adapters.filter((a) => a.managed).map(async (a) => a.close()));
    if (ended.every((e) => e.status === 'fulfilled')) ticket.release();
    else if (completed) throw new AxalError('RUNTIME_NOT_ENDED', 'a measured runtime did not confirm shutdown and the host remains reserved');
  }
}
