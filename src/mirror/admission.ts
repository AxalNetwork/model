/**
 * Decides which content may be read. Path rules run before any blob is
 * opened; content rules run on an admitted blob before anything is kept.
 */
import type { ExclusionCode } from './contract.ts';
import type { TreeEntry } from './git.ts';

export interface AdmissionPolicy {
  maxBytes: number;
  /** Extension (with dot) or exact basename -> language. Anything else is not admitted. */
  languages: Record<string, string>;
  /** Records about people or customers. Listed, never read. */
  privatePaths: RegExp[];
  generatedPaths: RegExp[];
}

const SECRET_PATH = /(^|\/)(\.env(\.[^/]*)?|\.dev\.vars(\.[^/]*)?|\.npmrc|\.netrc|\.pypirc|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519)[^/]*|credentials(\.[^/]*)?|service-account[^/]*\.json|[^/]*\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|age|gpg|asc))$/i;
const ARCHIVE = /\.(zip|tar|tgz|gz|bz2|xz|zst|7z|rar|jar|war|whl|bundle|dmg|iso|docx?|xlsx?|pptx?|odt|ods|odp|epub)$/i;
const BINARY = /\.(png|jpe?g|gif|webp|avif|ico|icns|bmp|tiff?|psd|ai|sketch|fig|pdf|woff2?|ttf|otf|eot|mp[34]|m4a|mov|webm|wav|ogg|flac|wasm|so|dylib|dll|exe|bin|o|a|class|pyc|sqlite3?|db|parquet|onnx|pt|pth|gguf|safetensors|npy|npz|pkl|h5|hdf5)$/i;

/** Reasons that need only the tree entry. Null means the blob may be read. */
export function pathExclusion(entry: TreeEntry, policy: AdmissionPolicy): { code: ExclusionCode; detail: string } | null {
  const { path } = entry;
  if (entry.type === 'commit') return { code: 'submodule', detail: 'submodules are never fetched' };
  if (entry.mode === '120000') return { code: 'symlink', detail: 'link target is not read or followed' };
  if (/[\u0000-\u001f\u007f]/.test(path) || path.startsWith('/') || path.split('/').some((part) => part === '..' || part === '.' || part === '' || part.toLowerCase() === '.git')) {
    return { code: 'unsafe-path', detail: 'path cannot be cited or written safely' };
  }
  if (SECRET_PATH.test(path)) return { code: 'secret-path', detail: 'name is reserved for credentials or environment values' };
  if (policy.privatePaths.some((rule) => rule.test(path))) return { code: 'private-record', detail: 'folder holds records about people or agreements' };
  if (ARCHIVE.test(path)) return { code: 'archive', detail: 'archives and office containers are not opened' };
  if (BINARY.test(path)) return { code: 'binary-extension', detail: 'binary format' };
  if (policy.generatedPaths.some((rule) => rule.test(path))) return { code: 'generated-file', detail: 'tool output; read its source instead' };
  if (languageOf(path, policy) === null) return { code: 'not-allowlisted', detail: 'no admitted language for this name' };
  if (entry.size > policy.maxBytes) return { code: 'too-large', detail: `${entry.size} bytes exceeds ${policy.maxBytes}` };
  return null;
}

export function languageOf(path: string, policy: AdmissionPolicy): string | null {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  const known = (name: string): string | null => (Object.hasOwn(policy.languages, name) ? policy.languages[name]! : null);
  return known(base) ?? (dot > 0 ? known(base.slice(dot).toLowerCase()) : null);
}

/**
 * Credential formats with enough structure to match exactly. The scan is a
 * second line of defence: a hit withholds the whole file, and the detail
 * names the format and line, never the value.
 */
const SECRETS: [string, RegExp][] = [
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59})\b/],
  ['aws-access-key', /\b(?:AKIA|ASIA)[A-Z2-7]{16}\b/],
  ['stripe-live-key', /\b[sr]k_live_[A-Za-z0-9]{20,}\b/],
  ['slack-token', /\bxox[abprs]-\d{8,}-[A-Za-z0-9-]{20,}\b/],
  ['google-api-key', /\bAIza[A-Za-z0-9_-]{35}\b/],
  ['anthropic-key', /\bsk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{80,}/],
  ['openai-key', /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{20,}/],
];
const KEY_HEADER = /-----BEGIN (?:[A-Z0-9]{1,12} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g;
/**
 * Offset of a private key, or -1. A key is judged by its shape alone, because the fixed header of a real key looks like
 * filler. Line breaks may be real or written as escapes, and header lines may come first. Each marker looks at a bounded
 * piece of text, so hostile input cannot make this slow.
 */
function privateKeyAt(text: string): number {
  for (const marker of text.matchAll(KEY_HEADER)) {
    const start = marker.index + marker[0].length;
    for (const line of text.slice(start, start + 1_000).split(/\\+[nrt]|[\r\n]/)) {
      const body = line.replace(/^[\s"'`+,>|#*\\]+/, '');
      if (body === '' || /^[A-Za-z-]{3,20}: /.test(body)) continue;
      if (/^[A-Za-z0-9+/]{16}/.test(body)) return marker.index;
      break;
    }
  }
  return -1;
}
/** Values that say EXAMPLE, or repeat one letter, are documentation, not credentials. */
const PLACEHOLDER = /EXAMPLE|(.)\1{7}|x{6}|0123456789|abcdef(?:ghij|0123)|1234567890/i;

export function contentExclusion(content: Buffer): { code: ExclusionCode; detail: string } | null {
  if (content.subarray(0, 40).toString('latin1').startsWith('version https://git-lfs.github.com/spec/')) return { code: 'lfs-pointer', detail: 'LFS objects are never downloaded' };
  if (content.includes(0)) return { code: 'binary-content', detail: 'contains a NUL byte' };
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(content); } catch { return { code: 'invalid-utf8', detail: 'not valid UTF-8' }; }
  const key = privateKeyAt(text);
  if (key >= 0) return { code: 'secret-content', detail: `private-key-block at line ${text.slice(0, key).split('\n').length}` };
  for (const [name, pattern] of SECRETS) {
    for (const match of text.matchAll(new RegExp(pattern, 'g'))) {
      if (!PLACEHOLDER.test(match[0])) return { code: 'secret-content', detail: `${name} at line ${text.slice(0, match.index).split('\n').length}` };
    }
  }
  return null;
}
