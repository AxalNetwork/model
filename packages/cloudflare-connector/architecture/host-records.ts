import { inspect } from 'node:util';
import { AxalError, digestOf } from '../contracts.ts';
import type { Answer, Environment, Item } from './types.ts';

/**
 * Raw security records. They leave only through `use`, so that a log line, an error report or a tool
 * result cannot pick them up by accident: turning them into text or JSON throws or shows a placeholder.
 */
export class HostRecords {
  readonly #items: readonly Item[];
  readonly count: number;
  readonly digest: string;
  constructor(items: readonly Item[]) { this.#items = items; this.count = items.length; this.digest = digestOf(items); Object.freeze(this); }
  /** Gives a copy to trusted code. Return findings from here, and never the records. */
  use<T>(work: (items: Item[]) => T): T { return work(structuredClone(this.#items) as Item[]); }
  toJSON(): never { throw new AxalError('HOST_ONLY', 'host-only records do not become JSON'); }
  toString(): string { return '[host-only records]'; }
  [inspect.custom](): string { return '[host-only records]'; }
}

export type HostAnswer = Extract<Answer, { ok: false }> | {
  ok: true; operation: string; target: string; environment: Environment; records: HostRecords;
  page: { nextCursor: string | null; complete: boolean }; coverage: 'listed' | 'account'; flags: string[]; observedAt: string; receipt: string;
};
export interface HostReader {
  readonly project: string;
  readonly registryDigest: string;
  read(operationId: string, input: unknown, options?: { signal?: AbortSignal }): Promise<HostAnswer>;
}
