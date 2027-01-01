import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError, systemClock } from '#shared';
import { Graph } from '../graph/index.ts';
import { describeLocator, evaluateRights, privateFile, readPrivate, verifyLedger, type LedgerEntry, type RightsDecision } from '../intake/index.ts';
import { openAdapters, readRegistry, type Adapters, type Driver } from './adapters.ts';
import { ask, type AskOptions } from './ask.ts';
import { sourcesFromGit } from './code-source.ts';
import { arms, compareSearch, table } from './compare.ts';
import { OverlapReranker, TrigramEmbedder } from './embed.ts';
import { diagnose, stageTable } from './diagnose.ts';
import { RetrievalError } from './error.ts';
import { evaluate, type CaseSet } from './evaluate.ts';
import { STRATEGIES } from './find.ts';
import { ROLES, type Role } from './rank.ts';
import { EvidenceStore, type Reader } from './store.ts';

/**
 * node src/retrieval/cli.ts index-code --db <file> --access access.json --repo <clone> --commit <sha> --match <regex>
 * node src/retrieval/cli.ts ask        --db <file> --access access.json --commit <sha> "question"
 * node src/retrieval/cli.ts eval       --db <file> --access access.json --commit <sha> --cases cases.json
 * node src/retrieval/cli.ts diagnose   --db <file> --access access.json --commit <sha> --cases cases.json [--graph graph.db]
 * node src/retrieval/cli.ts compare    --db <file> --access access.json --commit <sha> --cases cases.json [--graph graph.db] [--models name,name]
 *
 * `ask`, `eval` and `diagnose` take `--strategy <name>`, one of STRATEGIES. Left out, the default runs.
 * `ask` also takes `--in <path,path/>`, `--role code|guide|decision|schema|config` and `--type ts,sql`. `--models` chooses
 * adapters by name from the list the host approved: AXAL_ADAPTERS is its file, AXAL_ADAPTERS_SHA256 its digest. The word
 * `synthetic` uses the two built-in stand-ins. `access.json` holds { reader, decisions, revocations, repositoryKey }.
 * It and the index stay outside every Git checkout. Without valid rights no index is even created.
 */
type Access = { reader: Reader; decisions: RightsDecision[]; revocations: LedgerEntry[]; repositoryKey: string };

function readAccess(path: string): Access {
  const a = JSON.parse(readPrivate(path).toString('utf8')) as Access, words = (x: unknown) => Array.isArray(x) && x.length > 0 && x.every((s) => typeof s === 'string' && s);
  if (!a?.reader || typeof a.reader.principal !== 'string' || !a.reader.principal || typeof a.reader.purpose !== 'string' || !a.reader.purpose || !words(a.reader.scopes) || !words(a.reader.lanes) || (a.reader.paths !== undefined && !words(a.reader.paths))) throw new RetrievalError('the access file names no reader with a purpose, scopes and lanes');
  if (!Array.isArray(a.decisions) || !Array.isArray(a.revocations) || typeof a.repositoryKey !== 'string' || !a.repositoryKey) throw new RetrievalError('the access file lacks decisions, revocations or the repository key');
  verifyLedger(a.revocations);
  return a;
}

/** `drivers` come from the program that starts this one, such as the host that owns the inference gateway. */
export async function main(argv: string[], drivers: Readonly<Record<string, Driver>> = {}): Promise<number> {
  const { positionals: [command, ...rest], values: v } = parseArgs({ args: argv, allowPositionals: true, options: Object.fromEntries(['db', 'access', 'repo', 'commit', 'match', 'cases', 'now', 'graph', 'models', 'compare-lanes', 'in', 'role', 'type', 'strategy'].map((k) => [k, { type: 'string' as const }])) });
  const need = (k: string): string => { const x = v[k]; if (typeof x !== 'string') throw new RetrievalError(`--${k} is required`); return x; };
  if (!['index-code', 'ask', 'eval', 'diagnose', 'compare'].includes(command ?? '')) throw new RetrievalError('usage: cli.ts index-code|ask|eval|diagnose|compare');
  const accessPath = need('access'), access = (): Access => readAccess(accessPath);
  const now = () => (typeof v.now === 'string' ? v.now : new Date().toISOString());
  const commit = need('commit'), a = access(), db = need('db');
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new RetrievalError('--commit takes a full commit id');
  if (command === 'index-code') {
    const right = evaluateRights(a.decisions, a.revocations, { sourceKey: a.repositoryKey, revision: commit, use: 'indexing', purpose: a.reader.purpose, now: now() });
    if (!right.allowed) throw new RetrievalError(`this commit may not be indexed: ${right.reason}`);
  }
  const models = command === 'compare' && typeof v.models === 'string' ? chosen(v.models, drivers) : {};
  const store = new EvidenceStore(privateFile(db, { create: command === 'index-code' }));
  let graph: Graph | null = null;
  try {
    if (command === 'index-code') {
      store.putDecisions(a.decisions);
      const match = new RegExp(need('match'));
      const all = execFileSync('git', ['-C', need('repo'), 'ls-tree', '-r', '-z', '--name-only', commit], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').filter(Boolean), files = all.filter((f) => match.test(f));
      let chunks = 0;
      for (let i = 0; i < files.length; i += 500) {
        const list = sourcesFromGit(need('repo'), commit, files.slice(i, i + 500), { rightsKey: a.repositoryKey, scope: a.reader.scopes[0] ?? '', observedAt: now() });
        store.putSources(list, { purpose: a.reader.purpose, now: now(), ledger: access().revocations });
        chunks += list.reduce((n, s) => n + s.chunks.length, 0);
      }
      // Last, and with every name: a file that `--match` leaves out is still there.
      store.putTree({ commit, paths: all, rightsKey: a.repositoryKey, scope: a.reader.scopes[0] ?? '' }, { purpose: a.reader.purpose, now: now(), ledger: access().revocations });
      console.log(JSON.stringify({ files: files.length, chunks }));
      return 0;
    }
    const list = (k: string) => (typeof v[k] === 'string' ? (v[k] as string).split(',').filter(Boolean) : undefined);
    const paths = list('in'), roles = list('role') as Role[] | undefined, types = list('type'), where = paths || roles || types ? { ...(paths ? { paths } : {}), ...(roles ? { roles } : {}), ...(types ? { types } : {}) } : null;
    if (roles?.some((r) => !ROLES.includes(r))) throw new RetrievalError(`--role is one of ${ROLES.join(', ')}`);
    if (typeof v.graph === 'string') graph = new Graph(privateFile(v.graph), systemClock);
    // The file is read again for every check, so a withdrawal written to it takes effect at once.
    const order = typeof v.strategy === 'string' ? v.strategy : null;
    if (order !== null && !Object.hasOwn(STRATEGIES, order)) throw new RetrievalError(`--strategy is one of ${Object.keys(STRATEGIES).join(', ')}`);
    const o: AskOptions = { ...(order === null ? {} : { strategy: STRATEGIES[order as keyof typeof STRATEGIES] }), store, reader: a.reader, commit, now, ledger: () => access().revocations, ...(where ? { where } : {}), ...(graph ? { graph } : {}) };
    if (command === 'eval') { console.log(JSON.stringify(await evaluate(JSON.parse(readFileSync(need('cases'), 'utf8')) as CaseSet, o), null, 2)); return 0; }
    if (command === 'diagnose') {
      const t = await diagnose(JSON.parse(readFileSync(need('cases'), 'utf8')) as CaseSet, o, () => performance.now());
      console.log(stageTable(t));
      for (const x of t) if (x.lostAt) console.log(JSON.stringify(x));
      return 0;
    }
    if (command === 'compare') {
      const lanes = list('compare-lanes');
      if (lanes?.some((lane) => lane !== 'code' && lane !== 'research' && lane !== 'live')) throw new RetrievalError('--compare-lanes takes code, research or live');
      const r = await compareSearch(JSON.parse(readFileSync(need('cases'), 'utf8')) as CaseSet, o, arms(models, lanes as Reader['lanes']), { clock: () => performance.now(), memory: process.memoryUsage.rss, sampleRss: process.memoryUsage.rss });
      console.log(table(r));
      // Ids only: the questions and answers of an evaluation set stay in its own file.
      console.log(JSON.stringify({ ...r, rows: r.rows.map(({ failures, ...x }) => ({ ...x, failed: failures.map((f) => f.id) })) }));
      return r.comparable ? 0 : 3;
    }
    const r = await ask(rest.join(' '), o);
    if (r.status === 'abstained') { console.log(`No answer: ${r.reason}`); return 3; }
    r.claims.forEach((c, i) => console.log(`[${i + 1}] ${c.text}\n    ${c.citations.map((x) => `${x.sourceId} @ ${x.revision.slice(0, 12)} ${describeLocator(x.locator)}`).join('; ')}\n`));
    for (const c of r.conflicts) console.log(`Disagrees (${c.resolution}): ${c.a.sourceId} and ${c.b.sourceId}`);
    return 0;
  } finally { graph?.close(); store.close(); }
}

function chosen(names: string, drivers: Readonly<Record<string, Driver>>): Adapters {
  if (names === 'synthetic') return { embedder: new TrigramEmbedder(), reranker: new OverlapReranker() };
  const path = process.env['AXAL_ADAPTERS'], pin = process.env['AXAL_ADAPTERS_SHA256'];
  if (!path || !pin) throw new RetrievalError('the host has approved no adapters');
  // The approval of a model runs by the real clock. `--now` only sets the day for which rights and sources are looked at.
  return openAdapters(readRegistry(readPrivate(path), pin), names.split(','), drivers, () => new Date().toISOString());
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (e) { console.error(`retrieval failed: ${e instanceof AxalError ? e.message : 'an input could not be read'}`); process.exitCode = 1; }
}
