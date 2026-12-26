import { deriveId } from './canonical.ts';

const DRIVE_HOSTS = new Set(['drive.google.com', 'docs.google.com', 'sheets.google.com', 'slides.google.com']);
const TRACKING = /^(utm_.*|gclid|fbclid|ref|ref_src|usp)$/i;

/**
 * One spelling per origin, so duplicates can be detected. It never decides a join:
 * two rows with the same locator still need the same Entry ID.
 * Returns null for anything that does not identify a source.
 */
export function canonicalLocator(raw: string): string | null {
  const text = raw.trim();
  if (/^drive:[\w-]{10,}$/.test(text)) return text;
  let url: URL;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (DRIVE_HOSTS.has(host)) {
    const id = /\/(?:d|folders)\/([\w-]{10,})/.exec(url.pathname)?.[1] ?? url.searchParams.get('id');
    return id && /^[\w-]{10,}$/.test(id) ? `drive:${id}` : null;
  }
  if (host === 'arxiv.org') {
    const id = /^\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?$/.exec(url.pathname)?.[1];
    if (id) return `arxiv:${id}`;
  }
  if (host === 'doi.org' || host === 'dx.doi.org') { try { return `doi:${decodeURIComponent(url.pathname.slice(1)).toLowerCase()}`; } catch { return null; } }
  const query = [...url.searchParams].filter(([k]) => !TRACKING.test(k)).sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0));
  const q = query.length ? `?${new URLSearchParams(query)}` : '';
  return `https://${host}${url.port ? `:${url.port}` : ''}${url.pathname.replace(/\/+$/, '')}${q}`;
}

/** Stable across reruns and row moves. A source without a locator is keyed by tab and Entry ID. */
export function sourceKeyOf(locator: string, fallback: { tab: string; entryId: string }): string {
  const c = canonicalLocator(locator);
  return c ? deriveId('src', 'locator', c) : deriveId('src', 'row', fallback.tab, fallback.entryId);
}
