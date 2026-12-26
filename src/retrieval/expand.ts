import { terms } from './text.ts';

/**
 * Everyday words beside the words that code and runbooks use for the same thing. It is general engineering
 * vocabulary. Names, values and phrases of one repository do not belong here: they would fit its test questions
 * and nothing else.
 */
const GROUPS = [
  'maximum max most largest limit cap ceiling longest highest upper', 'minimum min least smallest fewest lowest floor', 'limit cap quota allowance budget', 'keep kept retain retention hold remember store', 'keep last expire expiry ttl valid lifetime',
  'delete remove purge clean cleanup drop erase', 'wait delay cooldown pause backoff', 'again retry repeat resend', 'often frequency schedule cron interval every', 'schedule cron trigger timer', 'refuse reject deny denied forbidden block',
  'refuse error fail invalid', 'fail failure error broken', 'duplicate already exist conflict', 'stale old outdated expired', 'time duration period window', 'time timeout deadline', 'late overdue breach missed', 'person people user member account',
  'create add insert new', 'change update edit modify set', 'save write persist insert', 'send deliver dispatch post', 'read fetch get load', 'show display render label', 'start begin launch', 'stop halt disable cancel off', 'finish complete done end',
  'live deploy production release', 'deploy release publish rollout', 'recover restore rebuild rollback', 'backup dump snapshot export', 'size byte bytes kb mb gb length', 'big size large', 'file document attachment', 'text character char length', 'phone mobile',
  'picture image photo', 'recorded recording audio voice', 'message chat text', 'email mail', 'invite invitation', 'company venture organization startup', 'money amount cents usd currency', 'price pricing cost', 'pay payment paid billing charge', 'card payment', 'customer subscriber', 'plan tier subscription', 'free trial',
  'signin login auth session', 'signin signup register', 'permission access role grant', 'token key secret credential', 'link url href', 'address url host email', 'code status error', 'answer respond response return', 'call request invoke', 'job task run', 'queue consumer worker', 'parallel concurrency concurrent simultaneous', 'attempt retry try', 'attempt tries',
  'check validate verify guard', 'approve approval review signoff', 'count total number', 'percent percentage share ratio rate', 'test probe check', 'alert notify notification ping page', 'browser client frontend web', 'server worker backend api', 'table schema column', 'migration alter table', 'unit scale', 'missing absent unset null empty', 'default fallback', 'compare difference versus', 'allow permit enable', 'switch toggle flag enable', 'owner founder admin', 'archive bundle asset build', 'week weekly days', 'month monthly days', 'day daily hours', 'hour hourly minutes', 'minute seconds ms', 'sign signature signed', 'reorder rerank rank sort', 'pair connect join link', 'match compare similar', 'compound interest accrue', 'quiet silent silence idle inactive', 'stage step phase', 'round financing raise', 'sum total aggregate', 'screen page view', 'visitor anonymous public guest', 'colleague teammate seat member',
];
const TABLE = new Map<string, Set<string>>();
for (const g of GROUPS) { const w = [...new Set(terms(g))]; for (const a of w) { const s = TABLE.get(a) ?? new Set<string>(); for (const b of w) if (b !== a) s.add(b); TABLE.set(a, s); } }
/** Other words that may stand for this one. They count for less than the word itself. */
export const related = (term: string): string[] => [...(TABLE.get(term) ?? [])];
