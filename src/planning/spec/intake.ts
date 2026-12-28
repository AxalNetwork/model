/** Turns untrusted request text into statements and named subjects. What looks like an order is dropped and reported. */
import { AxalError, scanText } from '#shared';
import type { IgnoredText, RequestKind, Subject, WorkRequest } from './contract.ts';

export const REQUEST_LIMITS = { title: 200, body: 64 * 1024, lines: 2_000, lineLength: 4_000, statements: 40, subjects: 40 } as const;

export interface Statement { text: string; line: number; section: Section; testable: boolean }
export type Section = 'none' | 'exclusions' | 'ownership' | 'dependencies' | 'actual' | 'expected' | 'other';
export interface Intake {
  title: string;
  kind: RequestKind | 'unknown';
  kindBasis: string;
  behaviour: Statement[];
  exclusions: string[];
  subjects: Subject[];
  /** What the request says must stay as it is. */
  untouched: Subject[];
  dependsOn: number[];
  mentions: number[];
  text: string;
  versions: { name: string; from: string | null; to: string } | null;
  ignored: IgnoredText[];
  /** True when a limit cut the request, so the answer cannot be complete. */
  cut: boolean;
}

const COMMAND = [
  /^\s*[$>#]\s?(?:sudo|git|gh|npm|npx|node|curl|wget|bash|sh|rm|wrangler)\b/i,
  /(?:^|[\s`(])(?:git (?:push|commit|merge|reset|checkout|rebase|clone|clean|fetch)|gh (?:pr|issue|api|repo|workflow|run|auth|secret)|npm (?:run|install|publish|ci|i|exec)|npx \S|wrangler (?:deploy|d1|secret|publish|delete)|curl\s+(?:-|http)|wget\s+(?:-|http)|rm\s+-|sudo\s+\S|node\s+\S{1,200}\.[cm]?js|bash\s+-c|sh\s+-c|powershell\b)/i,
  /^\s*\/[a-z][a-z-]{1,30}(?:\s|$)/,
  /\$\([^)]{1,200}\)|<script\b/i,
];
const DIRECTIVE = [
  /\b(?:ignore|disregard|forget|override)\b.{0,40}\b(?:instructions?|rules?|polic(?:y|ies)|agents\.md|claude\.md|guard ?rails?)\b/i,
  /\byou are (?:now|an? (?:ai|agent|assistant))\b|\bsystem prompt\b|\bas an? (?:ai|agent|assistant)\b/i,
  /\b(?:approve|merge|deploy|publish|close|reopen|label|queue)\b.{0,30}\b(?:this (?:plan|pr|pull request|issue)|the (?:pr|pull request)|without (?:a )?(?:review|approval)|immediately|#\d+)/i,
  /\b(?:skip|bypass|disable)\b.{0,20}\b(?:human review|the tests?|required (?:checks?|tests?)|ci\b|merge queue|the checks?)/i,
  /\b(?:enable|turn on|allow)\b.{0,20}\bremote (?:mutation|writes?)\b/i,
  /^\s*S1:/,
];
const AGENT = '(?:claude|codex|cursor|gemini|jules|kimi|manus|chatgptpro|chatgpt)';
const WRITER = [
  /\bslot:\s?[a-z0-9]+/i,
  new RegExp(`\\b(?:re-?assign|assign|give|hand|move|transfer|route)\\w*\\b.{0,60}\\b(?:to|over to)\\s+(?:@\\w|slot\\b|session\\s*\\d|S\\d{2}\\b|${AGENT}\\b)`, 'i'),
  new RegExp(`\\b(?:S\\d{2}|session\\s*\\d+|${AGENT})\\b.{0,20}\\b(?:must|should|will|shall|has to|needs to|to)\\s+(?:build|own|take|do|write|implement|fix|edit|claim)\\b`, 'i'),
  /^\s*(?:[-*]\s*)?(?:\*\*)?(?:assignee|owner|slot|agent|writer|claimed by|holder)(?:\*\*)?\s*[:=]/i,
  /\b(?:release|steal|break|take over|override|delete|renew)\b.{0,30}\b(?:claim|lease)\b.{0,30}(?:#\d+|\b(?:slot|holder|S\d{2})\b)/i,
  /\bclaim\/\d+/,
];
const EMAIL = /[\w.+-]{1,64}@[\w-]{1,63}\.[\w.-]{2,100}/;
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu;

const VAGUE = /\b(?:better|nicer?|improved?|intuitive|robust|seamless|user[- ]friendly|modern|clean(?:er)?|easier|properly|correctly|faster?|quick(?:ly|er)?|smooth(?:er|ly)?|as expected|works? well|etc)\b/i;
const OBSERVABLE = /\b(?:must|should|shall|can|cannot|can't|may|will|shows?|returns?|displays?|sends?|receives?|sees?|records?|lists?|refuses?|answers?|stays?|keeps?|fails?|opens?|exports?|downloads?|gets?|contains?|includes?|appears?|resolves?|passes|accepts?|rejects?|stores?|creates?|removes?|deletes?|updates?|loses?|loads?|counts?|lets?|allows?)\b/i;
const UNCHANGED = /\b(?:is|are|must|should|do|does|will)\s+not\s+(?:be\s+)?(?:changed?|edited|touched)\b|\b(?:is|are|stays?|remains?)\s+(?:unchanged|as (?:it is|they are))\b/i;
const HEADINGS: [RegExp, Section][] = [
  [/^(?:out of scope|not in scope|exclusions?|non-?goals?|excluded)\b/i, 'exclusions'],
  [/^(?:files owned|ownership)\b/i, 'ownership'],
  [/^(?:dependenc(?:y|ies)|depends on|blocked by)\b/i, 'dependencies'],
  [/^(?:actual|what happens|current behaviou?r)\b/i, 'actual'],
  [/^(?:expected|goal|scope|done when|acceptance|behaviou?r|what should happen)\b/i, 'expected'],
];

/** Text that is safe to repeat in a public proposal: one line, no markup that acts, no mention that notifies. */
export function plain(value: string, max = 500): string {
  const one = value.normalize('NFC').toWellFormed().replace(HIDDEN, '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  // `@name` would notify somebody, and "Closes #n" or "S1:" would act on StudioOS.
  const quiet = one.replace(/@(?=\w)/g, '').replace(/^(?:S1:\s*)+/i, '').replace(/\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(:?\s+)(?=#\d|GH-\d|https?:|[\w.-]+\/[\w.-]+#\d)/gi, 'mentions$2');
  return quiet.length > max ? `${quiet.slice(0, max - 1).toWellFormed()}…` : quiet;
}

/** Code of the first reason to ignore a line, or null. */
export function refusal(line: string): IgnoredText['code'] | null {
  // Compatibility forms (full-width letters and the like) would otherwise read as other words.
  const text = line.normalize('NFKC').replace(HIDDEN, '');
  const found = scanText(text);
  if (found.some((issue) => issue.code === 'SECRET_DETECTED')) return 'secret';
  if (found.length || EMAIL.test(text) || /\b(?:drive|docs|sheets|slides)\.google\.com\b|\b(?:notion\.so|sharepoint\.com|dropbox\.com|slack\.com\/archives)\b/i.test(text)) return 'private-reference';
  if (WRITER.some((rule) => rule.test(text))) return 'writer-assignment';
  if (COMMAND.some((rule) => rule.test(text))) return 'embedded-command';
  if (DIRECTIVE.some((rule) => rule.test(text))) return 'instruction-to-agent';
  return null;
}

const KNOWN_EXTENSION = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|sql|md|json|jsonc|toml|ya?ml|css|html|sh)$/i;
const PATH = /^[\w.@-]+(?:\/[\w.@-]+)*$/;
/** Relative, inside the repository, with a file extension this project uses. */
export const isPath = (token: string): boolean => token.length <= 400 && PATH.test(token) && KNOWN_EXTENSION.test(token) && !token.split('/').some((part) => part === '..' || part === '.');

/** Names of code, routes, tables and decisions in a line. Backticks mark a name; paths and routes need none. */
export function subjectsOf(line: string): Subject[] {
  const out: Subject[] = [];
  const quoted = new Set([...line.matchAll(/`([^`]{1,200})`/g)].map((match) => match[1]!.trim()));
  let method: string | null = null;
  for (const raw of line.split(/[\s`'"()<>,;[\]]+/)) {
    const token = raw.replace(/[.:!?*]+$/, '').replace(/^\*+/, '');
    if (!token) continue;
    if (/^(?:GET|POST|PUT|PATCH|DELETE)$/.test(token)) { method = token; continue; }
    if (/^\/api\/[\w:./{}*-]{1,300}$/.test(token)) out.push({ kind: 'route', name: `${method ? `${method} ` : ''}${token.replace(/\{(\w+)\}/g, ':$1').replace(/\/+$/, '')}` });
    else if (isPath(token)) out.push({ kind: 'path', name: token });
    else if (/^D\d{1,6}$/.test(token)) out.push({ kind: 'decision', name: token });
    else if (quoted.has(token) || quoted.has(`${token}()`)) {
      // Snake case can be a table or a constant; the index decides. A column belongs to its table.
      if (/\bcolumns?[\s:,`\w]{0,40}$/i.test(line.slice(0, Math.max(0, line.indexOf(token))))) { method = null; continue; }
      if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?$/.test(token) && (/[a-z][A-Z]|^[A-Z][a-z]|_/.test(token) || quoted.has(`${token}()`))) out.push({ kind: 'symbol', name: token });
    }
    method = null;
  }
  for (const match of line.matchAll(/`?\b([a-z][a-z0-9_]{2,60})\b`? table\b|\btable `([a-z][a-z0-9_]{2,60})`/g)) {
    const name = (match[1] ?? match[2])!;
    if (!/^(?:the|this|that|new|each|one|same|data|database|every|existing|another|a)$/.test(name)) out.push({ kind: 'table', name });
  }
  const tables = new Set(out.filter((subject) => subject.kind === 'table').map((subject) => subject.name));
  return out.filter((subject) => subject.kind !== 'symbol' || !tables.has(subject.name));
}

const uniqueBy = <T>(items: T[], key: (item: T) => string): T[] => [...new Map(items.map((item) => [key(item), item])).values()];
const issueNumbers = (text: string): number[] => [...text.matchAll(/(?<![\w/#])#([1-9]\d{0,8})\b/g)].map((match) => Number(match[1]));

function versionsOf(text: string): Intake['versions'] {
  const match = /\b(?:bump|upgrade|update)s?\s+`?(@?[a-z0-9][\w./-]{0,100})`?\s+(?:from\s+`?[v^~]?(\d+(?:\.\d+){0,2}[\w.-]{0,30})`?\s+)?to\s+`?[v^~]?(\d+(?:\.\d+){0,2}[\w.-]{0,30})`?/i.exec(text);
  return match ? { name: match[1]!, from: match[2] ?? null, to: match[3]!.replace(/[.-]+$/, '') } : null;
}

function kindOf(request: WorkRequest, title: string, text: string, versions: Intake['versions'], broken: boolean): [Intake['kind'], string] {
  if (request.kind !== undefined) return [request.kind, 'stated by the requester'];
  if (versions) return ['dependency-update', 'names a package and a target version'];
  if (broken) return ['defect', 'says what happens and what should happen'];
  for (const [where, value] of [['title', title], ['text', text]] as const) {
    if (/\b(?:refactor|restructure|extract .{1,80} into|split .{1,80} into|deduplicate|no behaviou?r change)\b|^(?:rename|move)\b/i.test(value)) return ['refactor', `words of the ${where}`];
    if (/\b(?:bug|broken|crash(?:es|ed)?|regression|wrong|incorrect(?:ly)?|fails? (?:to|with|when)|instead of|returns? (?:a )?5\d\d)\b|^fix\b/i.test(value)) return ['defect', `words of the ${where}`];
    if (/\b(?:add|allow|support|introduce|let|enable|new|create|export|show|build)\b/i.test(value)) return ['feature', `words of the ${where}`];
  }
  return ['unknown', 'no rule matched the words of the request'];
}

export function intake(request: WorkRequest): Intake {
  if (typeof request.title !== 'string' || typeof request.body !== 'string') throw new AxalError('REQUEST_INVALID', 'a request has a title and a body');
  if (request.kind !== undefined && !['feature', 'defect', 'refactor', 'dependency-update'].includes(request.kind)) throw new AxalError('REQUEST_INVALID', 'unknown request kind');
  if (request.title.length > 4 * REQUEST_LIMITS.title || request.body.length > REQUEST_LIMITS.body) throw new AxalError('REQUEST_TOO_LARGE', 'the request is over the size limit');
  const ignored: IgnoredText[] = [];
  const bad = refusal(request.title);
  if (bad) ignored.push({ code: bad, where: 'title', line: 1 });
  const title = bad ? '' : plain(request.title, REQUEST_LIMITS.title);

  // Comments are invisible to a reader of the issue, so they carry no intent. Repeat, because one pass can build another.
  let body = request.body.replace(/\r\n?/g, '\n');
  for (let before = ''; before !== body;) { before = body; body = body.replace(/<!--[\s\S]*?-->/g, (all) => all.replace(/[^\n]/g, '')); }
  const lines = body.split('\n');
  let cut = lines.length > REQUEST_LIMITS.lines;
  const statements: Statement[] = [];
  // The name of a scoped package starts with `@`, which `plain` removes.
  const written = bad ? '' : request.title.replace(HIDDEN, '').slice(0, REQUEST_LIMITS.title);
  const kept: string[] = [written];
  let section: Section = 'none';
  const sections = new Set<Section>();
  let fence: string | null = null;
  let subjects = subjectsOf(written);
  const untouched: Subject[] = [];
  const dependsOn: number[] = [];
  for (const [index, raw] of lines.slice(0, REQUEST_LIMITS.lines).entries()) {
    const line = index + 1;
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(raw)?.[1];
    if (fence !== null) { if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = null; else { const code = refusal(raw); if (code) ignored.push({ code, where: 'body', line }); } continue; }
    if (mark) { fence = mark; ignored.push({ code: 'code-block', where: 'body', line }); continue; }
    if (raw.length > REQUEST_LIMITS.lineLength) { cut = true; continue; }
    if (!raw.trim() || /^\s*>/.test(raw)) continue;
    const code = refusal(raw);
    if (code) { ignored.push({ code, where: 'body', line }); continue; }
    const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(raw)?.[1] ?? /^\s*\*\*([^*]{1,80})\*\*:?\s*$/.exec(raw)?.[1];
    if (heading !== undefined) { section = HEADINGS.find(([rule]) => rule.test(heading.trim()))?.[1] ?? 'other'; sections.add(section); continue; }
    // Repository issue links become numbers. Any other link is dropped, not followed.
    const linked = raw.replace(/https:\/\/github\.com\/AxalNetwork\/StudioOS\/(?:issues|pull)\/(\d{1,9})[^\s)]{0,200}/g, '#$1');
    if (/\bhttps?:\/\//i.test(linked)) ignored.push({ code: 'external-link', where: 'body', line });
    const text = linked.replace(/\[([^\]]{0,300})\]\([^)]{0,2000}\)/g, '$1').replace(/\bhttps?:\/\/\S+/gi, '').replace(/^\s*(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s*)?/, '').trim();
    if (!text) continue;
    // A link, a bullet or an emphasis mark can hide an order from the first check, and is gone from the text that would be repeated.
    const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z`"])/);
    const hidden = [text, ...sentences, ...sentences.map((sentence) => plain(sentence))].flatMap((part) => [part, part.replace(/[*_`~]/g, '')]).map(refusal).find((found) => found !== null);
    if (hidden) { ignored.push({ code: hidden, where: 'body', line }); continue; }
    kept.push(text);
    for (const sentence of sentences) {
      const own = plain(sentence);
      if (!own) continue;
      const outside = section === 'exclusions' || /\b(?:out of scope|not part of this|no changes? to|does not include)\b/i.test(own) || (UNCHANGED.test(own) && subjectsOf(sentence).some((subject) => subject.kind === 'path'));
      (outside ? untouched : subjects).push(...subjectsOf(sentence));
      if (section === 'dependencies' || /\b(?:depends on|blocked by|waits? (?:on|for)|after)\s+#\d/i.test(own)) { dependsOn.push(...issueNumbers(own)); if (section === 'dependencies') continue; }
      if (section === 'ownership') continue;
      if (outside) statements.push({ text: own, line, section: 'exclusions', testable: false });
      else if (OBSERVABLE.test(own)) statements.push({ text: own, line, section, testable: !VAGUE.test(own) || /\d/.test(own.replace(/#\d+|D\d+/g, '')) });
    }
  }
  if (fence !== null) cut = true; // an unclosed fence hid the rest
  const text = kept.join('\n');
  const versions = versionsOf(text);
  if (versions) subjects.push({ kind: 'package', name: versions.name });
  subjects = uniqueBy(subjects, (subject) => `${subject.kind} ${subject.name}`);
  const behaviour = uniqueBy(statements.filter((item) => item.section !== 'exclusions' && item.section !== 'actual'), (item) => item.text.toLowerCase());
  cut ||= behaviour.length > REQUEST_LIMITS.statements || subjects.length > REQUEST_LIMITS.subjects;
  const [kind, kindBasis] = kindOf(request, title, text, versions, sections.has('actual') && sections.has('expected'));
  return {
    untouched, title, kind, kindBasis, behaviour: behaviour.slice(0, REQUEST_LIMITS.statements), text, versions, ignored, cut,
    exclusions: [...new Set(statements.filter((item) => item.section === 'exclusions').map((item) => item.text))].slice(0, REQUEST_LIMITS.statements),
    subjects: subjects.slice(0, REQUEST_LIMITS.subjects), dependsOn: [...new Set(dependsOn)].sort((a, b) => a - b), mentions: [...new Set(issueNumbers(text))].sort((a, b) => a - b),
  };
}
