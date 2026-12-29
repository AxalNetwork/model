import type { Hit } from './store.ts';

/** What a document says about itself at its top. `outdated` has a successor or was put away. `draft` was never approved. */
export type Standing = 'current' | 'outdated' | 'draft';
/** How much of the beginning counts. Further down, such words are about the subject and not about the document. */
export const HEAD_CHARS = 700;

const any = (...x: string[]) => `(?:${x.join('|')})`;
/** What a document can call itself. "The contract" or "the 2023 policy" is something that it speaks about. */
const KIND = String.raw`(?:documents?|docs?|memos?|minutes|notes?|pages?|polic(?:y|ies)|versions?|plans?|files?|records?|reports?|rules?|terms|figures|numbers|prices|price list|list|table|text|articles?|space|section|instructions?|rates|offer|agreement|contract|programme|program|scheme|guide(?:lines?)?|manual|handbook|checklist|procedure|process|standard|agreement|edition|run ?book|playbook|template|budget|forecast|sheet|paper|proposal|draft)`;
/** The document itself: "this price list", "it" at the start of a sentence, or "the document". */
const SELF = any(String.raw`th(?:is|ese)(?: \p{L}+){0,3}? ${KIND}(?: (?:of|from|for|on) [^.;:!\n]{1,40}?)?`, String.raw`the (?:document|doc|memo|note|page|file|text|(?:rules?|terms|figures|numbers|prices|text|version) (?:below|here|on this page))`, 'all rules', 'this', 'these', 'it', '(?:every|any)thing (?:below|here|on this page)');
const IS = String.raw`(?:is|are|was|were|has|have|had)(?: (?:been|now|since|already|formally|officially|long|therefore|only|still|just|currently|merely|all))*`;
const GONE = any('superseded', 'obsolete', 'out-?dated', 'out[- ]of[- ]date', 'archived', 'deprecated', 'retired', 'withdrawn', 'replaced', 'rescinded', 'revoked', 'repealed', 'cancell?ed', 'discontinued', 'expired', 'lapsed', 'void', 'stale', 'overtaken', String.raw`no longer (?:valid|current|in force|in use|in effect|used|binding|appl(?:y|ies|icable)|followed|correct|maintained|up to date)`, 'not (?:valid|in force|in use) any ?more', 'of historical interest only');
const DRAFTY = String.raw`(?:preliminary|provisional|unconfirmed|unapproved|unsigned|unreleased|pre-release|tentative|draft)`;
const RAW = any(String.raw`(?:draft[ -])*draft`, String.raw`${DRAFTY}(?: (?:working|internal))?(?: (?:version|text|copy|edition|data|figures|outline|only|${KIND}))`, 'unconfirmed', 'preliminary', 'tentative', 'pre-release', 'unreleased', 'placeholder(?: page| text)?', String.raw`(?:(?:very|working|early|rough|first|second|third|final|internal|preliminary|initial|unapproved|discussion)[ -])*draft`, String.raw`(?:not|never) (?:yet |been |formally |officially )*(?:approved|in force|agreed|final|adopted|signed off|decided|ratified|binding|released|confirmed|voted on|reviewed)`, 'unapproved', 'provisional', 'work in progress', '(?:a )?proposal only', '(?:only )?a proposal', 'for discussion only', String.raw`(?:awaiting|pending|waiting for|subject to) (?:\p{L}+ ){0,3}?(?:approval|sign-?off|agreement|decision|vote)`);
/** What may follow such a word when it is all that is said. "Replaced parts" and "draft contracts" go on differently. */
const END = String.raw`(?=[\s*_|\])]*(?:$|[.,;:!?(\u2013\u2014-]|by\b(?! draft\b)|in favou?r of\b|since\b|as of\b|from\b|until\b|and\b|but\b|see\b|with effect\b|on (?:\d|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\p{L}*\b)|for (?:(?:your |further |internal )?(?:comments?|review|discussion|approval|reference|information)|the)\b|\d))`;
const WARN = String.raw`(?:(?:please note|note(?: well)?|nb|n\.b\.|heads[ -]?up|warning|attention|caution|important|careful|notice|reminder)[*_\s]*[:,.!\u2013\u2014-]*[\s*_]*(?:that )?)?`;
/** The start of a line or of a sentence, with whatever marks stand there. A table row such as "Cancelled | 12%" counts something, so a bare word there is no notice. */
const LINE = String.raw`^[\s>*_#|:~!\[(\u26a0\ufe0f-]*`, BARE = LINE.replace('|', ''), SENTENCE = String.raw`(?:^|[.!:;,?)\]\u2013\u2014-][*_]*\s)[\s>*_#|:~!\[(\u26a0\ufe0f-]*`;
const LABEL = String.raw`(?:(?:document |doc |current |approval )?(?:status|state)[*_\s]*[:|=\u2013-][*_\s|]*)`;
const re = (...parts: string[]) => new RegExp(parts.join(''), 'imu');

const OUTDATED = [
  re(LINE, LABEL, GONE, '\\b', END), re(SENTENCE, WARN, SELF, ' ', IS, ' ', GONE, '\\b', END), re(SENTENCE, WARN, SELF, ' no longer (?:appl(?:y|ies)|counts?|holds?|binds?)\\b'), re(SENTENCE, WARN, SELF, ' (?:expired|lapsed)\\b', END), re(LINE, GONE, String.raw`\s*[\])]`),
  re(BARE, WARN, GONE, '\\b', END), re(SENTENCE, WARN, String.raw`(?:(?:out-?dated|out[- ]of[- ]date|obsolete|superseded|archived|withdrawn|no longer (?:appl(?:y|ies)|valid|in force|in use))\b(?=[\s*_]*(?:$|[.!;:,(\u2013\u2014]))|(?:superseded|replaced|obsoleted) by\b)`),
  // Said by naming what came after: "The standard of August has replaced this page", "the 2026 rules took its place".
  re(String.raw`\b(?:has |have |now |which )?(?:replace[sd]?|supersede[sd]?|overrides?) th(?:is|ese)(?: \p{L}+)? ${KIND}\b`), re(String.raw`\b(?:took|takes?|taken) (?:the place of th(?:is|ese)|its place|their place)\b`),
  // Said by what the reader must not do, or by why it is still here.
  re(SENTENCE, WARN, String.raw`(?:please )?(?:do not|don['\u2019]t|never) (?:use|follow|rely on|apply|quote from|calculate with|work (?:with|from)) (?:(?:it|them|this|these)(?=[\s*_]*(?:$|[.;!,]| any ?more\b| any longer\b))|(?:this|these|the) (?:\p{L}+ )?`, KIND, String.raw`(?=[\s*_]*(?:$|[.;!,]| any ?more\b| any longer\b)))`), re(SENTENCE, String.raw`nothing (?:below|here|on this page) `, any('should', 'may', 'must', 'can', 'is', 'still', 'applies', 'counts')),
  re(SENTENCE, WARN, String.raw`(?:(?:it|this \p{L}+) is )?(?:only )?(?:kept|stored|left here|preserved|retained) (?:here )?(?:only |just |purely )?(?:for|as) (?:the |our |an? )?(?:records?|reference|archives?|audit(?:ors?)?|history|historical)\b`),
  re(LINE, WARN, String.raw`(?:(?:for )?(?:page )?history only|historical (?:copy|version|page|document|text)|(?:expired|obsolete|superseded|withdrawn|archived|out-?dated) (?:copy|edition|${KIND}))\b`, END),
  re(SENTENCE, WARN, String.raw`(?:you are (?:looking at|reading)|this is) (?:an? |the )?(?:earlier|older|old|previous|former|last year['\u2019]s|superseded) (?:version|edition|copy|${KIND})\b`),
  re(String.raw`\ba (?:newer|later|corrected|revised|more recent) (?:one|version|edition|copy) (?:exists|is (?:available|in use|in force)|has been (?:issued|published)|went up)\b`),
  re(SENTENCE, WARN, String.raw`(?:please )?(?:scrap|ignore|disregard|forget|bin) th(?:is|ese)(?: (?:one|${KIND}))?(?=[\s*_]*(?:$|[.,;:!\u2013\u2014-]))`), re(SENTENCE, WARN, String.raw`we (?:have |had )?(?:stopped|ceased|given up|gave up|no longer) (?:using|use|follow(?:ing)?|work(?:ing)? (?:with|by)) th(?:is|ese)(?: ${KIND}\b|(?=[\s*_]*(?:$|[.,;:!]| any ?more\b)))`),
  re(String.raw`\b(?:(?:any|every)thing|what(?:ever)? (?:you read|is written|stands|follows|is)) (?:below|here|on this page) (?:(?:does|do|is|will|are) ?(?:not|n['\u2019]t)|no longer|is no longer|has (?:ended|expired))\b(?! (?:cover|include|replace|a complete|exhaustive|mention|legal))`),
  // An agreement or an offer about itself: "Offer ended 15 August", "Ran out at the end of June", "Valid for 2023 only, which has closed".
  re(LINE, WARN, String.raw`(?:(?:offer|promotion|programme|program|scheme|campaign) (?:ended|closed)|ended|ran out|expired|lapsed) (?:on |in |at the end of |at )?(?:\d|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\p{L}* \d)`), re(SENTENCE, String.raw`(?:the )?(?:term|validity) of th(?:is|ese) ${KIND} (?:has )?(?:ended|expired|ran out|lapsed)\b`),
  re(LINE, String.raw`(?:valid(?:ity)?|in (?:effect|force)|version|rev(?:ision)?|edition)\b[^\n]{0,80}?(?:[\[(](?:expired|lapsed|withdrawn|superseded|obsolete|replaced)[\])]|\bwhich ha(?:s|ve) (?:now |since )?(?:closed|ended|expired|passed)\b)`),
];
const DRAFT = [
  re(LINE, LABEL, any(RAW, 'proposal', 'proposed', 'under review', 'in review'), '\\b', END), re(SENTENCE, WARN, SELF, ' ', IS, ' ', '(?:an? |the )?', any(RAW, 'proposal'), '\\b', END), re(BARE, WARN, RAW, '\\b', END),
  re(SENTENCE.replaceAll('|:~', ':~'), WARN, String.raw`(?:not|never) (?:yet |been )*(?:approved|agreed|adopted|signed off)\b`, END), re(SENTENCE, WARN, SELF, String.raw` (?:still |first )?(?:needs|awaits|requires|waits for) (?:\p{L}+ ){0,3}?(?:approval|sign-?off|vote|decision)\b`),
  re(LINE, RAW, String.raw`\s*[\])]`),
  re(SENTENCE, String.raw`(?:nobody|no one|no partner|neither \p{L}+) has (?:yet )?(?:approved|agreed (?:to )?|signed off(?: on)?) (?:th(?:is|ese)|it|them)\b`),
  re(SENTENCE, WARN, String.raw`(?:(?:this|it) is |here is )?(?:(?:just|only|merely) )?(?:my|our|an?|a (?:first|rough|very rough)) (?:(?:first|early|rough|very|own|personal) ){0,3}(?:suggestion|sketch|pass|attempt|thoughts?|idea|outline)\b`, END), re(SENTENCE, String.raw`(?:(?:just|only|very|first|early) ){0,3}(?:rough|first|early) (?:(?:first|early) )?(?:pass|sketch|outline|ideas|thoughts|attempt)\b`, END),
  re(SENTENCE, String.raw`(?:i am|i['\u2019]m|we are|we['\u2019]re) still (?:writing|drafting|working on|editing) (?:this|it|these)\b`), re(SENTENCE, WARN, SELF, String.raw` (?:is|are) still being (?:written|drafted|worked on|discussed|edited)\b`),
  re(String.raw`\b(?:has|have) (?:yet|still) to (?:consider|approve|agree(?: to)?|sign(?: off)?|vote on|decide on|adopt|confirm) (?:th(?:is|ese)|it)\b`), re(String.raw`\b(?:will|['\u2019]ll|to|must|is to) (?:first )?(?:vote on|be asked to (?:pass|approve|adopt|agree to)) (?:it|this|these)\b`),
  re(SENTENCE, String.raw`(?:submitted|sent|put|goes|going) to [^.\n]{2,40}? for (?:approval|(?:a )?decision|sign-?off)\b`), re(String.raw`\b(?:approval|approved|decision|sign-?off)(?: (?:date|by))?[*_]*\s*(?::|is|still)\s*[*_]*(?:still )?(?:pending|open|outstanding|missing|to be decided|tbd)\b`), re(SENTENCE, String.raw`(?:decision|approval|sign-?off) (?:outstanding|pending|still open|still missing)\b`),
  re(SENTENCE, WARN, String.raw`(?:shared|sent round|open|out|circulated) for (?:\p{L}+ ){0,2}(?:reactions?|feedback|comments?|consultation|discussion)\b`, END), re(SENTENCE, String.raw`(?:version|text|copy) for (?:\p{L}+ )?(?:consultation|comments?|discussion|feedback)\b`), re(String.raw`\b(?:comments|feedback|remarks|corrections) (?:are |is )?(?:welcome|wanted|please)?\s?(?:until|by|before) (?:\d|\p{L}+day\b|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|the end)\p{L}*)[^.\n]{0,40}\b(?:then|before (?:it|we|the)|deci(?:de|sion)|vote)\b`),
  re(String.raw`^[^\n]{3,90}? v(?:ersion )?\.?\s?0\.\d+\s*[)\]]?\s*$`),
  // In a title, at its end: "Remote work rules (draft)".
  re(String.raw`^[^\n]{3,90}?\s*[(\[,:\u2013\u2014-]\s*(?:(?:(?:first|second|early|rough|working) )?draft(?: (?:\d+|v\d+|for \p{L}+))?|preliminary|provisional|proposal|unapproved)\s*[)\]]?\s*$`),
];

/** Reads the notice at the top of a document. Only what speaks of the document itself counts. A replaced draft is outdated. */
export function standingOf(head: string): Standing {
  const top = head.slice(0, HEAD_CHARS);
  return OUTDATED.some((r) => r.test(top)) ? 'outdated' : DRAFT.some((r) => r.test(top)) ? 'draft' : 'current';
}
/** Code and observations have no such notice. A document in the repository can be outdated, and there a draft is what the code ships. */
export const hasNotice = (h: Pick<Hit, 'lane' | 'sourceId'>): boolean => h.lane === 'research' || (h.lane === 'code' && /\.mdx?$/.test(h.sourceId));
