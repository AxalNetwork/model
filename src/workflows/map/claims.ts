/**
 * What a document says about a page, beside what the source serves (#27). The source always decides. A document can be
 * older or newer than the code, and it describes intent, so a claim that the source does not support stays a claim.
 *
 * It reads the table rows of StudioOS's route map: name, audience, address, where it is live, backend, status.
 */
import type { Graph } from '../../graph/index.ts';

export const CLAIM_STATUSES = ['CURRENT', 'DONE', 'UPGRADE', 'RESKIN', 'PARTIAL', 'NEW', 'RETIRED', 'OUT OF SCOPE'] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];
/** Whether the word says that the page is there today. An upgrade changes a page that exists. */
const SAYS_LIVE: Readonly<Record<ClaimStatus, boolean | null>> = { CURRENT: true, DONE: true, UPGRADE: true, RESKIN: true, PARTIAL: true, NEW: false, RETIRED: false, 'OUT OF SCOPE': null };

export interface Claim { document: string; name: string; status: ClaimStatus | null; addresses: string[]; requests: { method: string; path: string }[]; files: string[] }
/** `open`: only a pattern such as `/:handle` or `/admin/*` takes the address. What it shows there is decided at run time, so nothing is settled. */
export type Served = 'page' | 'redirect' | 'open' | 'none';
/**
 * `agrees`: the status and the source fit together. `built-since`: it is called new, and every address is served now.
 * `partly-served`: only some addresses are. `not-served`: it is called live, and no address is. `still-served`: it is called retired, and an
 * address shows a page. `planned`: it is called new, and nothing is served.
 * `not-settled`: it names no whole address or no known status, or only an open pattern takes one of its addresses.
 */
export const CLAIM_VERDICTS = ['agrees', 'built-since', 'partly-served', 'not-served', 'still-served', 'planned', 'not-settled'] as const;
export type ClaimVerdict = (typeof CLAIM_VERDICTS)[number];
export interface CheckedClaim {
  claim: Claim; verdict: ClaimVerdict; addresses: { path: string; served: Served }[];
  /** Backend that the row names and this commit does not have. A row can name what is still to be written. */
  missingRequests: string[]; missingFiles: string[];
}

const ticked = (text: string): string[] => [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]!.trim());
/** The rows of one document. Text around them is not read, and no sentence in it is taken for a fact. */
export function readClaims(document: string, text: string): Claim[] {
  const lines = text.split('\n');
  const rows = lines.filter((line) => /^\| (?!-)/.test(line) && !/^\| *(?:Canvas|Name|Page)\b[^|]*\| *(?:Audience|Roles?)\b/i.test(line));
  return rows.flatMap((row) => {
    const cells = row.replace(/\\\|/g, '¦').split('|').slice(1).map((cell) => cell.trim());
    if (cells.length < 6) return [];
    const at = cells.findIndex((cell, index) => index >= 3 && (CLAIM_STATUSES as readonly string[]).includes(cell.replace(/[*_]/g, '').trim()));
    const status = at < 0 ? null : cells[at]!.replace(/[*_]/g, '').trim() as ClaimStatus;
    const outside = rows.length === 1 ? lines.filter((line) => /^- /.test(line)).map((line) => ticked(line)[0] ?? '') : [];
    const backend = [...cells.slice(3, at < 0 ? 5 : at).flatMap(ticked), ...outside];
    return [{
      document, name: cells[0]!.replace(/[*_`]/g, ''), status,
      addresses: [...new Set(ticked(cells[2]!).filter((item) => /^\/[\w:/.*-]*$/.test(item) && !item.startsWith('/api/')))],
      requests: backend.flatMap((item) => { const found = /^(GET|POST|PUT|PATCH|DELETE) (\/api\/[\w:/.-]+)$/.exec(item); return found ? [{ method: found[1]!, path: found[2]! }] : []; }),
      files: [...new Set(backend.filter((item) => /^(?:[\w/-]+\/)?[\w-]+\.ts$/.test(item)))],
    }];
  });
}

/** `paths` are the files of the commit. */
export function checkClaims(claims: readonly Claim[], graph: Graph, paths: readonly string[]): CheckedClaim[] {
  const files = paths.filter((path) => path.startsWith('cloudflare-worker/src/'));
  const parts = (path: string): string[] => path.split('/').filter(Boolean);
  // A pattern that only shows the not-found page serves nobody.
  const pages = graph.pages(undefined, 100_000).results.filter((view) => view.path !== '*' && !(view.renders.length && view.renders.every((edge) => /NotFound/.test(edge.label)))).map((view) => ({ parts: parts(view.path), leads: view.renders.length > 0 && view.renders.every((edge) => /\bNavigate\b|Redirect/.test(edge.label)) }));
  const served = (path: string): Served => {
    const whole = path.endsWith('/*');
    const wanted = parts(whole ? path.slice(0, -2) : path);
    const found = new Set<Served>();
    for (const page of pages) {
      const rest = page.parts.at(-1) === '*';
      const own = rest ? page.parts.slice(0, -1) : page.parts;
      if (own.length > wanted.length ? !whole : own.length < wanted.length && !rest) continue;
      const shared = Math.min(own.length, wanted.length);
      const spelled = own.slice(0, shared).every((part, i) => part === wanted[i] || (part.startsWith(':') && wanted[i]!.startsWith(':')));
      const taken = own.slice(0, shared).every((part, i) => part === wanted[i] || part.startsWith(':'));
      if (spelled && own.length >= wanted.length) found.add(page.leads ? 'redirect' : 'page'); else if (taken && !whole) found.add('open');
    }
    return (['page', 'redirect', 'open'] as const).find((state) => found.has(state)) ?? 'none';
  };
  return claims.map((claim) => {
    // `/review` after `/admin/testing` is usually the rest of an address. Without the start it cannot be checked, so it is tried behind the first one.
    const [first] = claim.addresses;
    const addresses = claim.addresses.map((path) => { const own = served(path); const behind = (own === 'none' || own === 'open') && first !== undefined && path !== first ? served(`${first}${path}`) : 'none'; return behind === 'none' || behind === 'open' ? { path, served: own } : { path: `${first}${path}`, served: behind }; });
    const there = addresses.filter((item) => item.served === 'page' || item.served === 'redirect').length;
    const live = claim.status === null ? null : SAYS_LIVE[claim.status];
    let verdict: ClaimVerdict;
    if (!addresses.length || live === null || addresses.some((item) => item.served === 'open')) verdict = 'not-settled';
    else if (claim.status === 'RETIRED') verdict = addresses.some((item) => item.served === 'page') ? 'still-served' : 'agrees';
    else if (there && there < addresses.length) verdict = 'partly-served';
    else if (live) verdict = there ? 'agrees' : 'not-served';
    else verdict = there ? 'built-since' : 'planned';
    return {
      claim, verdict, addresses,
      missingRequests: claim.requests.filter(({ method, path }) => !graph.route(method, path.replace(/:\w+/g, 'x')).results.length).map(({ method, path }) => `${method} ${path}`),
      missingFiles: claim.files.filter((name) => !files.some((path) => path.endsWith(`/${name}`))),
    };
  });
}

export function renderClaims(checked: readonly CheckedClaim[], commit: string): string {
  const table = (head: string[], body: (string | number)[][]): string => [`| ${head.join(' | ')} |`, `| ${head.map((_, i) => (i ? '---:' : '---')).join(' | ')} |`, ...body.map((row) => `| ${row.join(' | ')} |`)].join('\n');
  const of = (verdict: ClaimVerdict): CheckedClaim[] => checked.filter((item) => item.verdict === verdict);
  const said = [...CLAIM_STATUSES, null];
  const line = (item: CheckedClaim): string => `- ${item.claim.name} (${item.claim.status}): ${item.addresses.map(({ path, served }) => `\`${path}\` ${served === 'none' ? 'is not served' : served === 'open' ? 'is not settled' : served === 'redirect' ? 'leads elsewhere' : 'is served'}`).join(', ')}. \`${item.claim.document}\``;
  const list = (verdict: ClaimVerdict): string => of(verdict).map(line).join('\n') || '- none';
  return [
    `Source at \`${commit}\`. ${checked.length} rows of the route map were read.`, '',
    'The source decides. That a page is served does not prove that everything the row describes is in it.', '',
    table(['The document says', ...CLAIM_VERDICTS], said.map((status) => [status ?? '(no known status)', ...CLAIM_VERDICTS.map((verdict) => of(verdict).filter((item) => item.claim.status === status).length)])), '',
    '## Called live, and not served', '', list('not-served'), '',
    '## Called live or new, and served in part', '', list('partly-served'), '',
    '## Called new, and served now', '', list('built-since'), '',
    '## Called new, and not served: planned', '', list('planned'), '',
    '## Called retired, and still a page', '', list('still-served'), '',
    '## Backend that a row names and this commit does not have', '',
    checked.filter((item) => item.missingRequests.length || item.missingFiles.length).map((item) => `- ${item.claim.name} (${item.claim.status ?? 'no status'}): ${[...item.missingRequests, ...item.missingFiles].map((name) => `\`${name}\``).join(', ')}`).join('\n') || '- none',
  ].join('\n');
}
