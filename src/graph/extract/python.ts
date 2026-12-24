/** Python facts through CPython's own parser, in a subprocess that only ever parses. */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AxalError } from '#shared';
import { emptyFacts, type FileFacts, type Span } from '../facts.ts';
import { looksLikeSql, sqlFacts } from './sql.ts';

const SCRIPT = fileURLToPath(new URL('./python_facts.py', import.meta.url));
type Raw = Partial<FileFacts> & { strings: { text: string; by: number; span: Span }[] };

/** Facts per input, in order. When no interpreter exists each file says so instead of looking empty. */
export function extractPython(texts: string[], python = 'python3'): FileFacts[] {
  if (!texts.length) return [];
  const result = spawnSync(python, ['-I', '-S', SCRIPT], {
    input: texts.map((text, id) => `${JSON.stringify({ id, text })}\n`).join(''),
    env: { PATH: process.env['PATH'] ?? '', PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8', maxBuffer: 1 << 30, timeout: 300_000,
  });
  if (result.error && (result.error as NodeJS.ErrnoException).code === 'ENOENT') {
    return texts.map(() => ({ ...emptyFacts(), problems: [{ code: 'parser-unavailable', span: [1, 1, 0, 0], detail: 'python3 was not found' }] }));
  }
  if (result.status !== 0) throw new AxalError('PYTHON_PARSER_FAILED', (result.stderr || String(result.error)).slice(-300));
  const lines = result.stdout.split('\n').filter(Boolean);
  if (lines.length !== texts.length) throw new AxalError('PYTHON_PARSER_FAILED', `${lines.length} of ${texts.length} files answered`);
  return lines.map((line) => {
    const { strings, ...raw } = (JSON.parse(line) as { facts: Raw }).facts;
    const facts: FileFacts = { ...emptyFacts(), ...raw };
    for (const { text, by, span } of strings) {
      if (!looksLikeSql(text)) continue;
      for (const fact of sqlFacts(text)) facts.sql.push({ op: fact.op, object: fact.object, name: fact.name, by, span });
    }
    return facts;
  });
}
