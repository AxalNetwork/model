import { randomBytes } from 'node:crypto';
import { AxalError, digestOf, type Clock } from '../contracts.ts';
import type { Connector } from '../architecture/types.ts';
import { SealedBox } from '../security/cursor.ts';
import { toolsOf, type Tool, type ToolChoice } from './tools.ts';

/**
 * How much of the tool list one answer may hold. The host sets it, never a client. Without it a list has
 * one page, as before.
 */
export type DiscoveryLimits = {
  clock: Clock;
  /** Most tools on one page. */
  maxTools?: number;
  /** Most bytes of one whole response as JSON, with its envelope, `_meta` and cursor. The line feed of stdio comes on top. */
  maxBytes?: number;
  /** How long a cursor works. Five minutes when left out, and an hour at most. */
  ttlMs?: number;
};
export type Listing =
  | { ok: true; tools: Tool[]; digest: string; nextCursor: string | null }
  | { ok: false; reason: 'CURSOR_INVALID' }
  /** All definitions together are over what the host allows for the context of the model. */
  | { ok: false; reason: 'TOOLS_TOO_LARGE'; tools: number; bytes: number; maxBytes: number }
  /** One definition alone is over `maxBytes`. It is named and never cut. */
  | { ok: false; reason: 'TOOL_TOO_LARGE'; tool: string; bytes: number; maxBytes: number };
type Position = { next: string; expiresAt: number };

const MAX_CURSOR = 512;
const bytesOf = (v: unknown): number => Buffer.byteLength(JSON.stringify(v));
const whole = (v: number | undefined, least: number, most: number): boolean => v === undefined || (Number.isSafeInteger(v) && v >= least && v <= most);

/**
 * The tool list of one session, in pages. Every page asks the connector again what is allowed now. A
 * cursor holds for this session, project, grant and exact list: when a tool is added, withdrawn or
 * changed, the list has to be started again, so nobody puts two different lists together.
 */
export class ToolLists {
  readonly #connector: Connector;
  readonly #choice: ToolChoice;
  readonly #limits: DiscoveryLimits | undefined;
  readonly #maxToolBytes: number;
  readonly #maxPageBytes: number;
  /** A key of its own for each session. A cursor of another session, or from before a restart, does not open. */
  readonly #box = new SealedBox<Position>(randomBytes(32), 'tool list');
  constructor(connector: Connector, choice: ToolChoice, limits?: DiscoveryLimits, maxToolBytes = Infinity, maxMessageBytes = Infinity) {
    if (limits && !(typeof limits.clock?.nowMs === 'function' && whole(limits.maxTools, 1, 1000) && whole(limits.maxBytes, 1024, 16 * 1024 * 1024) && whole(limits.ttlMs, 1000, 3_600_000))) throw new AxalError('DISCOVERY_INVALID', 'the limits need a clock, 1 to 1,000 tools, 1 kB to 16 MB, and one second to one hour');
    this.#connector = connector; this.#choice = choice; this.#limits = limits; this.#maxToolBytes = maxToolBytes;
    this.#maxPageBytes = Math.min(limits?.maxBytes ?? Infinity, maxMessageBytes);
  }

  /** `wrap` makes the whole response from a page, so that the limit covers what is really sent. */
  page(cursor: unknown, wrap: (page: { tools: Tool[]; digest: string; nextCursor: string | null }) => unknown): Listing {
    const invalid: Listing = { ok: false, reason: 'CURSOR_INVALID' };
    const limits = this.#limits;
    // Without pages there was never a cursor, so none can be right.
    if (cursor !== undefined && (!limits || typeof cursor !== 'string' || cursor.length > MAX_CURSOR)) return invalid;
    const tools = toolsOf(this.#connector, this.#choice);
    const bytes = this.#maxToolBytes === Infinity ? 0 : bytesOf(tools);
    if (bytes > this.#maxToolBytes) return { ok: false, reason: 'TOOLS_TOO_LARGE', tools: tools.length, bytes, maxBytes: this.#maxToolBytes };
    const digest = digestOf(tools);
    if (!limits) return { ok: true, tools, digest, nextCursor: null };

    const now = limits.clock.nowMs();
    const context = { cursor: 'tools/1', project: this.#connector.project, binding: this.#connector.binding ?? null, registry: this.#connector.registryDigest, list: digest };
    let from = 0;
    if (cursor !== undefined) {
      const position = this.#box.open(cursor as string, context, now);
      from = position ? tools.findIndex((t) => t.name === position.next) : -1;
      if (from < 1) return invalid;
    }
    const expiresAt = now + (limits.ttlMs ?? 300_000);
    const make = (count: number) => {
      const next = tools[from + count];
      return { tools: tools.slice(from, from + count), digest, nextCursor: next ? this.#box.seal({ next: next.name, expiresAt }, context) : null };
    };
    const maxBytes = this.#maxPageBytes;
    const most = Math.min(limits.maxTools ?? Infinity, tools.length - from);
    // Everything around the tools, with the longest cursor that this list can have. Then the tools are added up.
    const longest = tools.reduce((a, b) => (b.name.length > a.length ? b.name : a), '');
    let size = bytesOf(wrap({ tools: [], digest, nextCursor: this.#box.seal({ next: longest, expiresAt }, context) }));
    let count = 0;
    while (count < most) {
      const more = bytesOf(tools[from + count]) + (count > 0 ? 1 : 0);
      if (size + more > maxBytes) break;
      size += more; count += 1;
    }
    // Near the end there may be no cursor, which leaves room that the sum above did not count.
    while (count < most && bytesOf(wrap(make(count + 1))) <= maxBytes) count += 1;
    if (count === 0) return { ok: false, reason: 'TOOL_TOO_LARGE', tool: String(tools[from]?.name), bytes: bytesOf(wrap(make(1))), maxBytes };
    return { ok: true, ...make(count) };
  }
}
