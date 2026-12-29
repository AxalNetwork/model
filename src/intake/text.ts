import { IntakeError } from './canonical.ts';

/** The text of a plain file, or the reason why there is none. A guess at the encoding would put wrong letters into a quotation. */
export function decodeText(bytes: Uint8Array): string {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) throw new IntakeError('text: written as UTF-16, export it as UTF-8');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new IntakeError('text: not written as UTF-8'); }
  if (/[\0-\x08\x0E-\x1F]/.test(text)) throw new IntakeError('text: holds control characters, so it is no text file');
  return text;
}
