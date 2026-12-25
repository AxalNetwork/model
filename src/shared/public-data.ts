import type { Issue } from './errors.ts';

type Rule = { name: string; code: 'SECRET_DETECTED' | 'PRIVATE_REFERENCE'; pattern: RegExp };

/**
 * High-signal patterns only. This is a backstop, not a data-loss prevention system: a clean
 * result does not prove that text is public. Patterns are split so this file does not match itself.
 * They run on untrusted text before the schema check. So a pattern must not start again at every
 * character of a long run: begin it at a rare literal, or bound what comes before one.
 */
export const PUBLIC_DATA_RULES: readonly Rule[] = [
  { name: 'private key block', code: 'SECRET_DETECTED', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'GitHub token', code: 'SECRET_DETECTED', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { name: 'AWS access key', code: 'SECRET_DETECTED', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { name: 'Slack token', code: 'SECRET_DETECTED', pattern: /\bxox[abeprs]-[A-Za-z0-9-]{10,}/ },
  { name: 'Stripe key', code: 'SECRET_DETECTED', pattern: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/ },
  { name: 'AI provider key', code: 'SECRET_DETECTED', pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}/ },
  { name: 'Google API key', code: 'SECRET_DETECTED', pattern: /\bAIza[A-Za-z0-9_-]{35}\b/ },
  { name: 'JSON web token', code: 'SECRET_DETECTED', pattern: /[A-Za-z0-9_-]{10}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { name: 'bearer credential', code: 'SECRET_DETECTED', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}/i },
  { name: 'URL with a password', code: 'SECRET_DETECTED', pattern: /[a-z0-9+.-]:\/\/[^\s/:@]+:[^\s/@]+@/i },
  { name: 'private Drive link', code: 'PRIVATE_REFERENCE', pattern: /\b(?:drive|docs)\.google\.com\/[^\s"'`<>)]{0,1000}[A-Za-z0-9_-]{20}/i },
  { name: 'home directory path', code: 'PRIVATE_REFERENCE', pattern: /(?:\/Users\/|\/home\/|[A-Z]:\\Users\\)(?!user\/|example\/|you\/)[A-Za-z0-9._-]+/ },
];

/** Names the rule and the place, never the matched value. */
export function scanText(text: string, path = ''): Issue<Rule['code']>[] {
  return PUBLIC_DATA_RULES.filter((rule) => rule.pattern.test(text)).map((rule) => ({ code: rule.code, message: `contains what looks like a ${rule.name}`, path }));
}

/** Scans every string and key of a JSON value. */
export function scanValue(value: unknown, path = ''): Issue<Rule['code']>[] {
  if (typeof value === 'string') return scanText(value, path);
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => [...scanText(key, path), ...scanValue(item, `${path}/${key}`)]);
}
