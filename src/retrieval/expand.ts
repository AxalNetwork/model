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
/** Words of venture building, investing and running a company. The same rule holds: general vocabulary, no names and no values. */
const VENTURE = [
  'raise raising fundraise fundraising bring target', 'fund vehicle pool', 'invest investment investor backer cheque check ticket', 'cheque check ticket', 'commitment commit pledge', 'lp backer limited partner', 'carry carried profit performance', 'fee charge commission markup cost price', 'hurdle preferred return',
  'valuation worth premoney postmoney', 'round financing seed series', 'convertible note safe instrument', 'convert conversion turn', 'ceiling cap', 'smallest minimum least', 'ownership stake equity share stock holding', 'ordinary common', 'vest vesting unvested earn', 'founder cofounder', 'dilution option pool',
  'distribution distributed paid payout dpi', 'multiple tvpi dpi moic', 'vote committee approval', 'lead led leader', 'partner manager principal', 'meeting gathering agm assembly event', 'decline pass reject no refuse', 'typical typically usually average median normal', 'initial first opening',
  'burn spend loss losing', 'runway cash months left', 'revenue sales income turnover arr mrr', 'receivable overdue owe unpaid late invoice', 'expense cost expenditure', 'margin profit', 'budget money allocation slice share', 'yearly annual year', 'monthly month', 'quarterly quarter',
  'churn attrition cancel cancellation leave lost logo', 'retention keep renew', 'customer client buyer user account', 'nps promoter satisfaction', 'pilot trial test site', 'interview conversation discovery', 'participant interviewee respondent', 'incentive reward thank voucher gift', 'recording audio tape', 'finding result outcome insight',
  'market segment sector', 'size sizing worth', 'grow growth growing cagr expand', 'competitor rival alternative vendor supplier', 'acquisition acquire bought purchase deal', 'region country territory geography', 'tariff duty customs import', 'employee worker staff person people headcount', 'accountant bookkeeper',
  'stop kill criterion halt end abandon', 'launch rollout entry enter', 'spinout spin separate', 'gate stage milestone', 'theme priority focus area', 'decision decide choose chosen', 'forecast projection prediction plan',
  'salary pay compensation earn wage stipend', 'band range level', 'bonus incentive', 'holiday leave vacation annual off', 'parent parental maternity paternity baby birth', 'bereavement death funeral', 'hire hiring recruit recruiting recruitment candidate', 'referral refer recommend introduce', 'resign resignation', 'residency resident eir', 'extension extend',
  'expense travel trip receipt', 'meal food allowance daily diem', 'hotel accommodation night', 'submit hand claim file',
  'outage incident down emergency severity', 'oncall rota duty', 'call phone ring contact', 'breach exposed leak privacy personal private', 'review reviewer approval signoff', 'coverage floor test', 'shared common', 'upload file attachment', 'exposure traffic rollout', 'restore recovery recover rto back',
  'backup export copy', 'fraction portion share percentage percent proportion', 'fast quickly speed soon within', 'big large largest', 'free trial', 'subscription licence license',
];
const tableOf = (groups: readonly string[]) => {
  const table = new Map<string, Set<string>>();
  for (const g of groups) { const w = [...new Set(terms(g))]; for (const a of w) { const s = table.get(a) ?? new Set<string>(); for (const b of w) if (b !== a) s.add(b); table.set(a, s); } }
  return table;
};
const CODE = tableOf(GROUPS), BUSINESS = tableOf([...GROUPS, ...VENTURE]);
export type Related = (term: string) => string[];
/** Other words that may stand for this one. They count for less than the word itself. */
export const related: Related = (term) => [...(CODE.get(term) ?? [])];
/** The same for documents alone. Among code these words mean other things, so there they cost more than they find. */
export const businessRelated: Related = (term) => [...(BUSINESS.get(term) ?? [])];
/** Whether a question goes to documents and not to code. Then the rules for documents apply. */
export const amongDocuments = (f: { commit?: string; reader: { lanes: readonly string[] } }): boolean => !(f.commit && f.reader.lanes.includes('code'));
export const relatedFor = (f: { commit?: string; reader: { lanes: readonly string[] } }): Related => (amongDocuments(f) ? businessRelated : related);

// Expand an abbreviation only when the question names it or spells out the whole phrase.
const GENERAL_INTENT = [
  ['RPO', 'recovery point objective'], ['RTO', 'recovery time objective'], ['SLO', 'service level objective'],
  ['DLQ', 'dead letter queue'], ['RBAC', 'role based access control'], ['MTTR', 'mean time to recovery'],
] as const;
const VENTURE_INTENT = [
  ['KPI', 'key performance indicator'], ['IC', 'investment committee'], ['LOI', 'letter of intent'],
  ['TAM', 'total addressable market'], ['ARR', 'annual recurring revenue'], ['MRR', 'monthly recurring revenue'],
  ['mandate', 'investment thesis'], ['milestone', 'founder objective'],
] as const;

export function intentRelated(question: string, f: Parameters<typeof relatedFor>[0]): Related {
  const ordinary = relatedFor(f), words = terms(question), phrase = ` ${words.join(' ')} `, more = new Map<string, string[]>();
  const entries = amongDocuments(f) ? [...GENERAL_INTENT, ...VENTURE_INTENT] : GENERAL_INTENT;
  for (const [short, long] of entries) {
    const key = terms(short)[0]!, expanded = terms(long);
    if (words.includes(key)) more.set(key, expanded);
    if (phrase.includes(` ${expanded.join(' ')} `)) more.set(expanded[0]!, [key, ...more.get(expanded[0]!) ?? []]);
  }
  return (term) => [...new Set([...(more.get(term) ?? []), ...ordinary(term)])];
}
