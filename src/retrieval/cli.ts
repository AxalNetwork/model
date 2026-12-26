import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError, systemClock } from '#shared';
import { Graph } from '../graph/index.ts';
import { describeLocator, type LedgerEntry, type RightsDecision } from '../intake/index.ts';
import { ask, type AskOptions } from './ask.ts';
import { sourcesFromGit } from './code-source.ts';
import { arms, compareSearch, table } from './compare.ts';
import { OverlapReranker, TrigramEmbedder, type Embedder, type Reranker } from './embed.ts';
import { RetrievalError } from './error.ts';
import { evaluate, type CaseSet } from './evaluate.ts';
import { ROLES, type Role } from './rank.ts';
import { EvidenceStore, type Reader } from './store.ts';

/**
 * node src/retrieval/cli.ts index-code --db <file> --access access.json --repo <clone> --commit <sha> --match <regex>
 * node src/retrieval/cli.ts ask        --db <file> --access access.json --commit <sha> "question"
 * node src/retrieval/cli.ts eval       --db <file> --access access.json --commit <sha> --cases cases.json
 * node src/retrieval/cli.ts compare    --db <file> --access access.json --commit <sha> --cases cases.json [--graph graph.db] [--models models.ts]
 *
 * `ask` also takes `--in <path,path/>`, `--role code|guide|decision|schema|config` and `--type ts,sql`. `--models` names a
 * local file that exports `embedder`, `reranker` or both. The word `synthetic` uses the two built-in stand-ins.
 * `access.json` holds { reader, decisions, revocations, repositoryKey }. Without it nothing can be read.
 */
type Access = { reader: Reader; decisions: RightsDecision[]; revocations: LedgerEntry[]; repositoryKey: string };

async function main(argv: string[]): Promise<number> {
  const { positionals: [command, ...rest], values: v } = parseArgs({ args: argv, allowPositionals: true, options: Object.fromEntries(['db', 'access', 'repo', 'commit', 'match', 'cases', 'now', 'graph', 'models', 'in', 'role', 'type'].map((k) => [k, { type: 'string' as const }])) });
  const need = (k: string): string => { const x = v[k]; if (typeof x !== 'string') throw new RetrievalError(`--${k} is required`); return x; };
  if (!['index-code', 'ask', 'eval', 'compare'].includes(command ?? '')) throw new RetrievalError('usage: cli.ts index-code|ask|eval|compare');
  const access = (): Access => JSON.parse(readFileSync(need('access'), 'utf8'));
  const now = () => (typeof v.now === 'string' ? v.now : new Date().toISOString());
  const store = new EvidenceStore(need('db')), commit = need('commit'), a = access();
  let graph: Graph | null = null;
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
    const list = (k: string) => (typeof v[k] === 'string' ? (v[k] as string).split(',').filter(Boolean) : undefined);
    const paths = list('in'), roles = list('role') as Role[] | undefined, types = list('type'), where = paths || roles || types ? { ...(paths ? { paths } : {}), ...(roles ? { roles } : {}), ...(types ? { types } : {}) } : null;
    if (roles?.some((r) => !ROLES.includes(r))) throw new RetrievalError(`--role is one of ${ROLES.join(', ')}`);
    if (typeof v.graph === 'string') graph = new Graph(v.graph, systemClock);
    // The file is read again for every check, so a withdrawal written to it takes effect at once.
    const o: AskOptions = { store, reader: a.reader, commit, now, ledger: () => access().revocations, ...(where ? { where } : {}), ...(graph ? { graph } : {}) };
    if (command === 'eval') { console.log(JSON.stringify(await evaluate(JSON.parse(readFileSync(need('cases'), 'utf8')) as CaseSet, o), null, 2)); return 0; }
    if (command === 'compare') {
      const m = v.models === 'synthetic' ? { embedder: new TrigramEmbedder(), reranker: new OverlapReranker() } : typeof v.models === 'string' ? ((await import(pathToFileURL(resolve(v.models)).href)) as { embedder?: Embedder; reranker?: Reranker }) : {};
      const r = await compareSearch(JSON.parse(readFileSync(need('cases'), 'utf8')) as CaseSet, o, arms(m), { clock: () => performance.now(), memory: () => process.memoryUsage().rss });
      console.log(table(r));
      // Ids only: the questions and answers of an evaluation set stay in its own file.
      console.log(JSON.stringify({ ...r, rows: r.rows.map(({ failures, ...x }) => ({ ...x, failed: failures.map((f) => f.id) })) }));
      return 0;
    }
    const r = await ask(rest.join(' '), o);
    if (r.status === 'abstained') { console.log(`No answer: ${r.reason}`); return 3; }
    r.claims.forEach((c, i) => console.log(`[${i + 1}] ${c.text}\n    ${c.citations.map((x) => `${x.sourceId} @ ${x.revision.slice(0, 12)} ${describeLocator(x.locator)}`).join('; ')}\n`));
    for (const c of r.conflicts) console.log(`Disagrees (${c.resolution}): ${c.a.sourceId} and ${c.b.sourceId}`);
    return 0;
  } finally { graph?.close(); store.close(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (e) { console.error(`retrieval failed: ${e instanceof AxalError ? e.message : 'an input could not be read'}`); process.exitCode = 1; }
}
