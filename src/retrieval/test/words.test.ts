import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { tokens } from '../text.ts';

test('a name with parts gives the whole and its parts, and a plain word only itself', () => {
  for (const [text, want] of [
    ['harbour', ['harbour']], ['snake_case', ['snakecase', 'snak', 'case']], ['camelCase', ['camelcase', 'camel', 'case']], ['D1Database', ['d1database', 'd1', 'databas']],
    ['HTTPServer', ['httpserver', 'http', 'server']], ['HTTP', ['http']], ['ÉtéNoir', ['éténoir', 'été', 'noir']], ['Q3', ['q3']], ['3D', ['3d', '3', 'd']],
  ] as const) assert.deepEqual(tokens(text), want, text);
});

/** The same without the short way for plain words. The short way may save time and change nothing. */
function slowly(text: string): string[] {
  return [...text.normalize('NFKC').matchAll(/[\p{L}\p{N}]+(?:_[\p{L}\p{N}]+)*/gu)].flatMap(([word]) => {
    const parts = word.split('_').flatMap((p) => p.replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2').split(' '));
    // A part alone goes through `tokens` as a plain word, in lower case.
    return [...(parts.length > 1 ? [word.replace(/_/g, '').toLowerCase()] : []), ...parts.flatMap((p) => tokens(p.toLowerCase()))];
  });
}
test('the short way for plain words gives the same words as the long way, over the code of this module', () => {
  const dir = new URL('../', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) { const t = readFileSync(new URL(f, dir), 'utf8'); assert.deepEqual(tokens(t), slowly(t), f); }
});
