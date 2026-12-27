/**
 * Which part of the venture platform a route of StudioOS belongs to, by its path. The rules were written from the
 * routes themselves and will drift with them: a path that no rule names is `unplaced`, and the report counts it.
 * A domain is a heading for a reader. It says nothing about who may use the route.
 */
export const DOMAINS = [
  'fundraising', 'investor-relationships', 'investor-matching', 'due-diligence', 'research', 'venture-management', 'fund-operations',
  'teams', 'ai-workflows', 'advisors-and-partners', 'community-and-growth', 'administration', 'account-and-platform', 'unplaced',
] as const;
export type Domain = (typeof DOMAINS)[number];

/** Path segments after `/api/`. The longest rule that fits wins. */
const RULES: Readonly<Record<Exclude<Domain, 'unplaced'>, string>> = {
  fundraising: `cycles/raise decks round-calls runway-bridge safe-issuances closings captable data-room room-library raise-ledger-evidence legalcap capital pipeline
    deck-reviewer shared-decisions deal-releases narrative-exports fills commitments`,
  'investor-relationships': 'portfolio-updates lp-reports investor-cohorts investor-seats relationships contacts reporting report-questions lab-report-shares messages follows investor-profile positions',
  'investor-matching': 'intro-requests introductions matches best-fit radar networkfx partnernet network needs signals watchlist deals/flow deals/match admin/network admin/network-profiles',
  'due-diligence': 'dd ic deals review-cases venture-scores venture-risk founder-risk references kyc scoring antiportfolio financial-statements admin/deals',
  research: `research research-source-imports research-review-requests market-intel market-intel-public market-sizing competitors competitor-prices insights personas validate
    crunchbase news cycles/validate founder/validate admin/market-observations testing admin/testing`,
  'venture-management': `company companies projects progress grow cycles formation financials financials metrics revenue spinout-lab studio founder legal company-ein brand products
    journal values assessment items compliance portfolio portfolio-support portfolio-notes portfolio-rights portfolio-saved-views portfolio-clauses portfolio-pro-rata portfolio-reporting-settings
    admin/formation admin/cohort admin/programs admin/program-grants admin/program-entitlements`,
  'fund-operations': 'funds fund-ledger fund-fees fund-booklets fund-notices fund-reporting fund-admin fund-sim fund-performance mark-requests advisor-grants jobs capacity-proposals admin/statements admin/capital-attestations',
  teams: 'teams team-rooms team-recruits channels work-graph cofounder member admin/team admin/work-graph admin/workgraph',
  'ai-workflows': 'ai ai-budget skills skill-workflows mcp connector assistant eadwyn agent-compute meeting-bots private-data admin/ai admin/ai-agents admin/ai-usage',
  'advisors-and-partners': `advisors advisor advisory mentors partner partners partner-onboard partner-portal partner-office-hours partner-settlements engagements orders quotes services perks consultations
    admin/partners admin/partner-profiles admin/partner-settlements admin/advisor-audit admin/referral-partners`,
  'community-and-growth': `events articles learning newsletter publish comarketing influencer refer-earn community-tasks tiktok linkedin search-console typeform wellbeing track share
    admin/learning admin/articles admin/events admin/community admin/influencers admin/x admin/publications admin/event-syndication admin/circles`,
  administration: 'admin licence branch infra internal tickets monitoring imports',
  'account-and-platform': `auth settings account profile me users onboarding profiling notifications calendar mail mail-link email billing payments mercury quickbooks trust connectors integrations developer
    public help search files usage activity dashboard digest realtime telegram customer-chat contact catalog meta client client-error health health-detail github`,
};
const TABLE = new Map(Object.entries(RULES).flatMap(([domain, text]) => text.split(/\s+/).filter(Boolean).map((prefix) => [prefix, domain as Domain] as const)));

export function domainOf(path: string): Domain {
  const parts = path.replace(/^\/api\//, '').split('/');
  if (!path.startsWith('/api/')) return 'unplaced';
  return TABLE.get(parts.slice(0, 2).join('/')) ?? TABLE.get(parts[0]!) ?? 'unplaced';
}
