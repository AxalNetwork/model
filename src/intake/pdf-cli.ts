import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError } from '#shared';
import { sha256 } from './canonical.ts';
import { parsePdf } from './parsers/pdf.ts';
import { privateDir, readPrivate, writePrivate } from './private-output.ts';

/**
 * node src/intake/pdf-cli.ts --file study.pdf --revision <revision> --private-out <folder>
 *
 * For a person who wants to know why pages of a PDF are held. `pdf-review.json` gets the exact file and revision, and for each held page the reasons and the
 * text that was found, to compare with the page. It releases nothing and gives no right. Standard output is counts only.
 */
function main(argv: string[]): number {
  const { values: v } = parseArgs({ args: argv, options: { file: { type: 'string' }, revision: { type: 'string' }, 'private-out': { type: 'string' } } });
  if (!v.file || !v.revision || !v['private-out']) { console.error('usage: pdf-cli.ts --file <pdf> --revision <revision> --private-out <folder outside Git>'); return 2; }
  const bytes = readPrivate(v.file), p = parsePdf(bytes, { review: true }), held = p.held ?? [];
  writePrivate(privateDir(v['private-out']), 'pdf-review.json', { schemaVersion: 'intake-pdf-review/1', revision: v.revision, contentDigest: sha256(bytes), parser: p.parser, held });
  const reasons: Record<string, number> = {};
  for (const r of held.flatMap((h) => h.reasons).sort()) reasons[r] = (reasons[r] ?? 0) + 1;
  console.log(JSON.stringify({ verifiedPages: new Set(p.blocks.map((b) => (b.locator.kind === 'page' ? b.locator.page : 0))).size, heldPages: held.length, reasons }, null, 2));
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Only fixed texts are printed. Anything else could quote a private file.
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(`review failed: ${e instanceof AxalError ? e.message : 'an input could not be read'}`); process.exitCode = 1; }
}
