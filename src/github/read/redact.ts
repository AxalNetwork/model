import { PUBLIC_DATA_RULES, scanValue } from '#shared';

const PERSONAL: [RegExp, string][] = [
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  [/(?<![\w/.-])@[A-Za-z0-9][A-Za-z0-9-]{0,38}(?![\w/-])/g, '[login]'],
  [/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g, '[ip]'],
];
const SECRET = PUBLIC_DATA_RULES.map((rule) => new RegExp(rule.pattern.source, rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`));

/** Replaces credentials, private links, e-mail addresses, logins and IP addresses. A backstop, not proof that text is public. */
export function redact(text: string): string {
  let out = text;
  for (const pattern of SECRET) out = out.replace(pattern, '[redacted]');
  for (const [pattern, mark] of PERSONAL) out = out.replace(pattern, mark);
  return out;
}

/** True when nothing we know how to recognise is left. Repository paths may contain a folder named `home`. */
export const isClean = (value: unknown, options: { paths?: boolean } = {}): boolean => scanValue(value).every((issue) => options.paths === true && issue.code === 'PRIVATE_REFERENCE');
