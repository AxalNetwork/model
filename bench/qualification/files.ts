import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AxalError } from '#shared';

const ROOT = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
/** Folders that Git ignores. */
const PRIVATE = ['private', '.axal'];
const MAX_BYTES = 20_000_000;

/** Reads one JSON file of limited size. The error names no path, because it could be private. */
export function readJson(path: string, maxBytes = MAX_BYTES): unknown {
  try {
    if (!statSync(path).isFile() || statSync(path).size > maxBytes) throw new Error();
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch { throw new AxalError('FILE_INVALID', 'a file is missing, too large or no JSON'); }
}
/** Writes a new private file. A place that Git would see is refused, and so is a file that exists. */
export function writePrivate(path: string, value: unknown, root = ROOT): void {
  const wanted = resolve(path);
  // The nearest folder that exists decides, so a link cannot lead back into the repository.
  let folder = dirname(wanted), rest = '';
  for (;;) { try { folder = realpathSync(folder); break; } catch { rest = join(folder.slice(dirname(folder).length + 1), rest); folder = dirname(folder); } }
  const real = join(folder, rest, wanted.slice(dirname(wanted).length + 1)), inside = relative(root, real);
  const outside = inside.startsWith(`..${sep}`) || inside === '..' || isAbsolute(inside);
  if (!outside && !PRIVATE.includes(inside.split(sep)[0]!)) throw new AxalError('PLACE_REFUSED', `a draft goes to ${PRIVATE.join('/ or ')}/ or outside the repository`);
  try { mkdirSync(dirname(real), { recursive: true }); writeFileSync(real, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 }); } catch { throw new AxalError('PLACE_REFUSED', 'the file exists or cannot be written'); }
}
