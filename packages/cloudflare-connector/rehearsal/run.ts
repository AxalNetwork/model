/**
 * The rehearsal at the terminal. It needs Node and this checkout, and no network.
 *
 *   node packages/cloudflare-connector/rehearsal/run.ts start --dir <new folder> --as human
 *   node packages/cloudflare-connector/rehearsal/run.ts next --dir <folder>
 *   node packages/cloudflare-connector/rehearsal/run.ts do --dir <folder> <command>
 *   node packages/cloudflare-connector/rehearsal/run.ts receipt --dir <folder>
 *   node packages/cloudflare-connector/rehearsal/run.ts cleanup --dir <folder>
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { argv } from 'node:process';
import { nowUtc, systemClock, type Clock } from '#shared';
import { EXERCISES, KIT, receiptFor, replay, type Journal } from './kit.ts';

const FILE = 'rehearsal-journal.json';
export async function main(args: readonly string[], clock: Clock = systemClock): Promise<{ code: 0 | 1 | 2; text: string }> {
  const rest = [...args]; const take = (name: string): string | undefined => { const i = rest.indexOf(name); return i < 0 ? undefined : rest.splice(i, 2)[1]; };
  const dir = take('--dir'); const as = take('--as'); const [step, ...words] = rest; const no = (text: string): { code: 2; text: string } => ({ code: 2, text });
  if (!dir || !['start', 'next', 'do', 'receipt', 'cleanup'].includes(step ?? '')) return no('usage: run.ts start|next|do|receipt|cleanup --dir <folder>');
  const path = join(dir, FILE);
  if (step === 'start') {
    if (as !== 'human' && as !== 'model' && as !== 'automation') return no('say who is working: --as human, --as model or --as automation');
    if (existsSync(dir) && readdirSync(dir).length > 0) return no('the folder is not empty. Use a new one');
    mkdirSync(dir, { recursive: true }); save(path, { kit: KIT, operator: as, startedAt: nowUtc(clock), shown: {}, entries: [] });
    return { code: 0, text: `ready: ${EXERCISES.length} exercises. Go on with \`next\`` };
  }
  if (!existsSync(path)) return no('there is no rehearsal in this folder. Begin with `start`');
  const journal = JSON.parse(readFileSync(path, 'utf8')) as Journal; if (journal.kit !== KIT) return no('this journal belongs to another version of the kit');
  if (step === 'cleanup') { rmSync(path); if (readdirSync(dir).length === 0) rmdirSync(dir); return { code: 0, text: 'the journal is deleted. Other files were left alone' }; }
  if (step === 'receipt') { const r = await receiptFor(journal); return { code: r.passed ? 0 : 1, text: JSON.stringify(r, null, 1) }; }
  // An exercise is over when it is done. A wrong first answer stays in the receipt.
  let current: (typeof EXERCISES)[number] | undefined; for (const x of EXERCISES) if (!(await replay(journal, x)).done) { current = x; break; }
  if (!current) return { code: 0, text: 'all exercises are finished. Go on with `receipt`' };
  if (step === 'next') { journal.shown[current.id] ??= nowUtc(clock); save(path, journal); return { code: 0, text: `${current.title}\n\n${current.situation}\n\nCommands: \`do help\`` }; }
  if (words.length === 0) return no('say what to do, for example `do status`'); if (!journal.shown[current.id]) return no('read the situation first, with `next`');
  journal.entries.push({ exercise: current.id, at: nowUtc(clock), command: words.join(' ') }); save(path, journal);
  const { answers, done } = await replay(journal, current); const last = answers.at(-1)!.answer;
  return { code: last.ok ? 0 : 1, text: `${last.code}\n${last.text}${done ? '\n\nThis exercise is finished. Go on with `next`' : ''}` };
}
const save = (path: string, journal: Journal): void => writeFileSync(path, `${JSON.stringify(journal, null, 1)}\n`);
if (import.meta.main) { const { code, text } = await main(argv.slice(2)); console.log(text); process.exitCode = code; }
