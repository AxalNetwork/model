/** Keeps notices in memory and signs a mock receipt. Nothing leaves the process. */
import { createHmac } from 'node:crypto';
import { digestOf } from '#shared';
import type { Notice, NoticeSink, Receipt } from '../automation/index.ts';

const sign = (notice: string, digest: string): string => createHmac('sha256', 'synthetic-key').update(`${notice} ${digest}`).digest('hex');
export const verifyReceipt = (r: Receipt): boolean => r.signature === sign(r.notice, r.digest);
export class MemorySink implements NoticeSink {
  readonly kind = 'memory' as const; readonly notices = new Map<string, Notice>(); down = false; forge = false;
  put(notice: Notice): Receipt {
    if (this.down) throw new Error('the sink is down');
    this.notices.set(notice.id, notice); const digest = digestOf(notice);
    return { notice: notice.id, digest, sink: 'memory', signature: this.forge ? 'x' : sign(notice.id, digest) };
  }
}
