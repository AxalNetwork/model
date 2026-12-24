import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError } from '#shared';
import { describeLocator, type LedgerEntry, type RightsDecision } from '../intake/index.ts';
import { ask, type AskOptions } from './ask.ts';
import { sourcesFromGit } from './code-source.ts';
import { RetrievalError } from './error.ts';
import { evaluate, type CaseSet } from './evaluate.ts';
import { EvidenceStore, type Reader } from './store.ts';

/**
 * node src/retrieval/cli.ts index-code --db <file> --access access.json --repo <clone> --commit <sha> --match <regex>
 * node src/retrieval/cli.ts ask        --db <file> --access access.json --commit <sha> "question"
 * node src/retrieval/cli.ts eval       --db <file> --access access.json --commit <sha> --cases cases.json
 *
 * `access.json` holds { reader, decisions, revocations, repositoryKey }. Without it nothing can be read.
 */
type Access = { reader: Reader; decisions: RightsDecision[]; revocations: LedgerEntry[]; repositoryKey: string };

async function main(argv: string[]): Promise<number> {
  const { positionals: [command, ...rest], values: v } = parseArgs({ args: argv, allowPositionals: true, options: Object.fromEntries(['db', 'access', 'repo', 'commit', 'match', 'cases', 'now'].map((k) => [k, { type: 'string' as const }])) });
  const need = (k: string): string => { const x = v[k]; if (typeof x !== 'string') throw new RetrievalError(`--${k} is required`); return x; };
  if (!['index-code', 'ask', 'eval'].includes(command ?? '')) throw new RetrievalError('usage: cli.ts index-code|ask|eval');
  const access = (): Access => JSON.parse(readFileSync(need('access'), 'utf8'));
  const now = () => (typeof v.now === 'string' ? v.now : new Date().toISOString());
  const store = new EvidenceStore(need('db')), commit = need('commit'), a = access();
  try {
    if (command === 'index-code') {
      store.putDecisions(a.decisions);
      const match = new RegExp(need('match'));
      const files = execFileSync('git', ['-C', need('repo'), 'ls-tree', '-r', '-z', '--name-only', commit], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').filter((f) => f && match.test(f));
      let chunks = 0;
      for (let i = 0; i < files.length; i += 500) {
        const list = sourcesFromGit(need('repo'), commit, files.slice(i, i + 500), { rightsKey: a.repositoryKey, scope: a.reader.scopes[0] ?? '', observedAt: now() });
        store.putSources(list, { purpose: a.reader.purpose, now: now(), ledger: access().revocations });
        chunks += list.reduce((n, s) => n + s.chunks.length, 0);
      }
      console.log(JSON.stringify({ files: files.length, chunks }));
      return 0;
    }
    // The file is read again for every check, so a withdrawal written to it takes effect at once.
    const o: AskOptions = { store, reader: a.reader, commit, now, ledger: () => access().revocations };
    if (command === 'eval') { console.log(JSON.stringify(await evaluate(JSON.parse(readFileSync(need('cases'), 'utf8')) as CaseSet, o), null, 2)); return 0; }
    const r = await ask(rest.join(' '), o);
    if (r.status === 'abstained') { console.log(`No answer: ${r.reason}`); return 3; }
    r.claims.forEach((c, i) => console.log(`[${i + 1}] ${c.text}\n    ${c.citations.map((x) => `${x.sourceId} @ ${x.revision.slice(0, 12)} ${describeLocator(x.locator)}`).join('; ')}\n`));
    for (const c of r.conflicts) console.log(`Disagrees (${c.resolution}): ${c.a.sourceId} and ${c.b.sourceId}`);
    return 0;
  } finally { store.close(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (e) { console.error(`retrieval failed: ${e instanceof AxalError ? e.message : 'an input could not be read'}`); process.exitCode = 1; }
}
