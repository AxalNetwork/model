/**
 * The rehearsal at the terminal. It needs Node and this checkout, and no network.
 *
 *   node packages/cloudflare-connector/rehearsal/run.ts start --dir <new folder> --as human
 *   node packages/cloudflare-connector/rehearsal/run.ts next --dir <folder>
 *   node packages/cloudflare-connector/rehearsal/run.ts do --dir <folder> <command>
 *   node packages/cloudflare-connector/rehearsal/run.ts receipt --dir <folder>
 *   node packages/cloudflare-connector/rehearsal/run.ts evidence --dir <folder>           one file for a reviewer
 *   node packages/cloudflare-connector/rehearsal/run.ts check --file <evidence file>      plays it again
 *   node packages/cloudflare-connector/rehearsal/run.ts statement --dir <folder>          for the witness
 *   node packages/cloudflare-connector/rehearsal/run.ts pair --dir <folder A> --with <folder B>
 *   node packages/cloudflare-connector/rehearsal/run.ts cleanup --dir <folder>
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { argv } from 'node:process';
import { AxalError, nowUtc, systemClock, type Clock } from '#shared';
import { checkEvidence, evidenceOf, EXERCISES, KIT, receiptFor, replay, type EvidenceFile, type Journal } from './kit.ts';
import { EMPTY, pair, type Side, type Statement } from './pair.ts';

const FILE = 'rehearsal-journal.json'; const STATEMENT = 'statement.json';
export async function main(args: readonly string[], clock: Clock = systemClock): Promise<{ code: 0 | 1 | 2; text: string }> {
  const rest = [...args]; const take = (name: string): string | undefined => { const i = rest.indexOf(name); return i < 0 ? undefined : rest.splice(i, 2)[1]; };
  const dir = take('--dir'); const as = take('--as'); const other = take('--with'); const file = take('--file'); const [step, ...words] = rest; const no = (text: string): { code: 2; text: string } => ({ code: 2, text });
  if (step === 'check') {
    let given: EvidenceFile; try { given = JSON.parse(readFileSync(file ?? '', 'utf8')) as EvidenceFile; } catch { return no('the file cannot be read'); }
    try { const wrong = await checkEvidence(given); return { code: wrong.length ? 1 : 0, text: wrong.length ? wrong.join('\n') : `the same result on this commit: ${given.digest}\nThis does not say who sat at the keyboard.` }; } catch { return no('the file is not complete'); }
  }
  if (!dir || !['start', 'next', 'do', 'receipt', 'evidence', 'statement', 'pair', 'cleanup'].includes(step ?? '')) return no('usage: run.ts start|next|do|receipt|evidence|check|statement|pair|cleanup --dir <folder>');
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
  if (step === 'evidence') { try { return { code: 0, text: JSON.stringify(await evidenceOf(journal), null, 1) }; } catch (error) { if (error instanceof AxalError) return no(error.message); throw error; } }
  if (step === 'statement') { const file = join(dir, STATEMENT); if (existsSync(file)) return no('there is a statement already'); writeFileSync(file, `${JSON.stringify(EMPTY, null, 1)}\n`); return { code: 0, text: `fill in ${STATEMENT} in this folder. Use no names and no addresses` }; }
  if (step === 'pair') {
    const sides: Side[] = [];
    for (const folder of [dir, other ?? '']) {
      const file = join(folder, FILE); const said = join(folder, STATEMENT); if (!folder || !existsSync(file) || !existsSync(said)) return no('each folder needs its journal and a statement of the witness');
      try { const j = JSON.parse(readFileSync(file, 'utf8')) as Journal; const s = JSON.parse(readFileSync(said, 'utf8')) as Statement; if (j.kit !== KIT) return no('a journal belongs to another version of the kit'); sides.push({ journal: j, statement: { ...EMPTY, ...s } }); } catch { return no('a file cannot be read'); }
    }
    const r = await pair(sides[0]!, sides[1]!); return { code: r.missing.length ? 1 : 0, text: JSON.stringify(r, null, 1) };
  }
  // An exercise is over when it is done. A wrong first answer stays in the receipt.
  let current: (typeof EXERCISES)[number] | undefined; for (const x of EXERCISES) if (!await finished(journal, x)) { current = x; break; }
  if (!current) return { code: 0, text: 'all exercises are finished. Go on with `receipt`' };
  if (step === 'next') { journal.shown[current.id] ??= nowUtc(clock); save(path, journal); return { code: 0, text: `${current.title}\n\n${current.situation}\n\nCommands: \`do help\`` }; }
  if (words.length === 0) return no('say what to do, for example `do status`'); if (!journal.shown[current.id]) return no('read the situation first, with `next`');
  journal.entries.push({ exercise: current.id, at: nowUtc(clock), command: words.join(' ') }); save(path, journal);
  const { answers, done } = await replay(journal, current); const last = answers.at(-1)!.answer;
  return { code: last.ok ? 0 : 1, text: `${last.code}\n${last.text}${done ? '\n\nThis exercise is finished. Go on with `next`' : ''}` };
}
/** The same commands always give the same end, so one process works it out once. */
const ends = new Map<string, boolean>();
async function finished(journal: Journal, x: (typeof EXERCISES)[number]): Promise<boolean> {
  const key = JSON.stringify([x.id, journal.entries.filter((e) => e.exercise === x.id).map((e) => e.command)]); let end = ends.get(key);
  if (end === undefined) { end = (await replay(journal, x)).done; ends.set(key, end); } return end;
}
const save = (path: string, journal: Journal): void => writeFileSync(path, `${JSON.stringify(journal, null, 1)}\n`);
if (import.meta.main) { const { code, text } = await main(argv.slice(2)); console.log(text); process.exitCode = code; }
