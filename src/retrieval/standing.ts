import type { Hit } from './store.ts';

/** What a document says about itself at its top. `outdated` has a successor or was put away. `draft` was never approved. */
export type Standing = 'current' | 'outdated' | 'draft';
/** How much of the beginning counts. Further down, such words are about the subject and not about the document. */
export const HEAD_CHARS = 700;

const LEAD = String.raw`^[\s>*_#|:-]*`, END = String.raw`(?=[\s*_|]*(?:$|[.,;:!(\u2013\u2014-]|by\b|on\b|in favou?r of\b|since\b|as of\b|and\b|for (?:comments?|review|discussion|reference|information)\b|\d))`;
const PUT_AWAY = String.raw`(?:superseded|obsolete|outdated|archived|deprecated|retired|withdrawn|replaced|no longer (?:valid|current|in force|in use|appl(?:y|ies|icable)|binding)|do not use)`;
const UNAPPROVED = String.raw`(?:(?:working |early |rough |first )?draft|not (?:yet )?(?:approved|in force|agreed|final)|unapproved|proposal only|for discussion only)`;
const LABEL = String.raw`(?:(?:document |doc |current )?(?:status|state)[*_\s]*[:|=\u2013-][*_\s|]*)`;
const NOTICE = String.raw`(?:(?:this|the|these|all) (?:document|doc|memo|note|page|policy|version|plan|file|record|report|rules?|terms|figures|text|guide|run ?book)\b[^.\n]{0,60}?\b(?:is|are|was|were|has been|have been)\s+(?:now\s+)?)`;
const re = (what: string) => [new RegExp(`${LEAD}${LABEL}${what}\\b${END}`, 'im'), new RegExp(`${LEAD}${NOTICE}${what}\\b${END}`, 'im')];
const OUTDATED = [...re(PUT_AWAY), new RegExp(`${LEAD}(?:superseded|replaced|obsoleted) by\\b`, 'im'), new RegExp(`${LEAD}(?:superseded|obsolete|outdated|archived|deprecated|do not use)[*_\\s]*(?:$|[.:;!(\\u2013\\u2014-])`, 'im')];
/** The same said by a verb: "these terms no longer apply". It may follow another sentence, but it must speak of the document or stand alone. */
const SPOKEN = new RegExp(`(?:^|[.!:]\\s)[\\s>*_#|]*(?:please note[:,]?\\s+)?(?:(?:this|the|these|all) (?:document|doc|memo|note|page|policy|version|plan|record|report|rules?|terms|figures|text|guide|run ?book)s?\\s+)?no longer (?:appl(?:y|ies)|valid|in force|binds?)\\b`, 'im');
const DRAFT = [...re(UNAPPROVED), new RegExp(`${LEAD}(?:draft|not (?:yet )?approved)[*_\\s]*(?:$|[.,:;!(\\u2013\\u2014-]|for (?:comments?|review|discussion|approval)\\b)`, 'im')];

/** Reads the notice at the top of a document. Only whole lines that speak of the document count. */
export function standingOf(head: string): Standing {
  const top = head.slice(0, HEAD_CHARS);
  return OUTDATED.some((r) => r.test(top)) || SPOKEN.test(top) ? 'outdated' : DRAFT.some((r) => r.test(top)) ? 'draft' : 'current';
}
/** Code and observations have no such notice. A document in the repository can be outdated, and there a draft is what the code ships. */
export const hasNotice = (h: Pick<Hit, 'lane' | 'sourceId'>): boolean => h.lane === 'research' || (h.lane === 'code' && /\.mdx?$/.test(h.sourceId));
