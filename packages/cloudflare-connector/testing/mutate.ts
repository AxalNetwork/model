/**
 * Breaks one guard at a time in a temporary copy and expects a test to fail. A mutant that survives is
 * a guard that nothing tests.
 *
 *   node packages/cloudflare-connector/testing/mutate.ts
 */
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';

const C = 'architecture/connector.ts', P = 'security/profile.ts', R = 'security/response.ts', K = 'security/cursor.ts', H = 'transport/http.ts', M = 'mcp/server.ts', D = 'architecture/define.ts', I = 'inventory/inventory.ts';
/** What is broken, the file, the text to replace and its replacement. */
const MUTANTS: readonly [string, string, string, string][] = [
  ['the input schema is not checked', C, "if (!validatorsOf(op).input(given)) refuse('INPUT_INVALID');", ''],
  ['the authorization verdict is ignored', C, 'if (!verdict.allowed) return refuse(authorityCode(verdict.code));', "if (!verdict.allowed) verdict.code; const v = verdict as { receipt?: string }; void v;"],
  ['authority is not checked again after a page', C, "if (ended !== null) refuse('AUTHORITY_ENDED');", ''],
  ['the credential account is not compared', C, 'claims.accountId !== accountId || ', ''],
  ['a credential may write', C, '!claims.permissionGroups.every(isReadGroup) || ', ''],
  ['a credential may lack the permission', C, ' || !op.permission.anyOf.some((g) => claims.permissionGroups.includes(g))', ''],
  ['an expired credential works', C, "(claims.expiresAt !== null && !(Date.parse(claims.expiresAt) > clock.nowMs()))", 'false'],
  ['an echoed credential passes', C, "if (credential.length > 0 && Buffer.from(answer.body).includes(credential)) return refuse('RESPONSE_UNSAFE');", ''],
  ['a rate limit is not remembered', C, 'pace.block(credentialRef, ms);', ''],
  ['Retry-After is ignored', C, "seconds(headers['retry-after']) ?? ", ''],
  ['an empty allowance is ignored', C, 'if (left && Number(left[1]) === 0)', 'if (false)'],
  ['the own request ceiling is gone', C, 'recent.length >= this.#max', 'false'],
  ['the page limit is gone', C, "if (next && next.page > limits.maxPages) return refuse('PAGINATION_LIMIT');", ''],
  ['a repeated cursor is followed', C, "else if (provider === state.provider) return refuse('RESPONSE_MALFORMED');", ''],
  ['an overfull page passes', C, "if (seen > size) return refuse('RESPONSE_DRIFT');", ''],
  ['a wrong page number passes', C, "if (echoed !== undefined && echoed !== state.page) return refuse('RESPONSE_MALFORMED');", ''],
  ['an early empty page passes', C, "if (more && seen === 0) return refuse('RESPONSE_MALFORMED');", ''],
  ['a named listing gives a cursor', C, 'if (listed) state = null;', ''],
  ['a named listing reads one page only', C, 'while (listed && state && items.length < scope.length)', 'while (false)'],
  ['a timeout does not end the call', C, 'response = await Promise.race([exchange, stopped]);', 'response = await exchange;'],
  ['a late credential is used', C, 'if (stop.signal.aborted) return refuse(why);\n        const how', 'const how'],
  ['the number of calls is not limited', C, "if (running >= limits.maxConcurrent) refuse('BUSY', 1000);", ''],
  ['a slot is never freed', C, 'finally { if (held) running -= 1; }', 'finally { }'],
  ['a failed envelope passes', C, "return answer['success'] === false ? refuse('PROVIDER_REFUSED', null, codes) : refuse('RESPONSE_DRIFT');", 'return answer;'],
  ['the byte limit is gone', C, "if (body.byteLength > limits.maxBytes) refuse('RESPONSE_TOO_LARGE');", ''],
  ['a failed audit still answers', C, "catch { code = 'INTERNAL'; }", 'catch { /* ignored */ }'],
  ['discovery ignores the authority', C, 'return authorization.visible({', 'return true || authorization.visible({'],
  ['the project is not compared', C, "if (authorization.project !== profile.project) throw new Error('the authorization belongs to another project');", ''],
  ['the cursor ignores the principal', C, 'binding: authorization.binding, ', ''],
  ['the cursor ignores the operation', C, 'operation: r.use.operationDigest, ', ''],
  ['the cursor ignores the input', C, ', input: r.use.inputDigest }', ' }'],
  ['a cursor never expires', K, 'state.expiresAt > now ? state : null', 'state'],
  ['any zone name is accepted', P, '.find((e) => e.name === input[\'zone\'])', '[0]'],
  ['a name outside the scope is accepted', P, "scope.find((e) => e.name === value)?.[p.as]", "(scope.find((e) => e.name === value)?.[p.as] ?? value)"],
  ['an unsafe name is accepted', P, ' || !SAFE_NAME.test(found)', ''],
  ['everything is in scope', P, "return scope === '*' || scope.some((e) => e[by] === value);", 'return true;'],
  ['an approval covers any table', P, ', operationDigest, params, inputDigest) :', ', operationDigest) :'],
  ['the grant ignores the project', P, '`cloudflare/${profile.project}/${op.id}:${target.alias}`', '`cloudflare/project-a/${op.id}:${target.alias}`'],
  ['a profile is not checked', P, "if (!isProfile(value)) return bad('the profile does not match its schema');", ''],
  ['one credential serves two accounts', P, "if ((credentials.get(t.credentialRef) ?? t.accountId) !== t.accountId) bad(`the credential of ${t.alias} is used for two accounts`);", ''],
  ['a foreign account in an answer passes', R, "if (op.result.account !== undefined && at(item, op.result.account) !== target.accountId) return refuse('RESPONSE_SCOPE');", ''],
  ['another resource in an answer passes', R, "if (wanted !== null && key !== wanted) return refuse('RESPONSE_SCOPE');", ''],
  ['a hidden reference is shown', R, 'if (inScope(c.target, f.kind, f.by, v)) return', 'if (true) return'],
  ['a credential in the data passes', R, "return refuse('RESPONSE_UNSAFE');", 'flags.add(\'X\');'],
  ['hidden characters pass', R, "value.replace(UNSEEN, '\\ufffd')", 'value'],
  ['broken UTF-8 passes', R, '{ fatal: true }', '{ fatal: false }'],
  ['a path may contain dots', H, ' || url.pathname !== `${BASE}${path}`', ''],
  ['redirects are followed', H, "redirect: 'error'", "redirect: 'follow'"],
  ['an endless body is read', H, 'if (size > maxBytes)', 'if (false)'],
  ['a write can be registered', D, "if (op.effect !== 'read' || op.idempotent !== true) return 'only idempotent reads can be registered';", ''],
  ['an account input can be registered', D, 'if (/account|token|credential|secret|sql|url|path|method|header|graphql/i.test(name))', 'if (false)'],
  ['a path outside the account can be registered', D, 'if (!r.path.startsWith(`/${op.scope}s/{${root}}`)', 'if (false'],
  ['a cancelled call answers', M, "return stop.signal.aborted ? null : { jsonrpc: '2.0', id, result };", "return { jsonrpc: '2.0', id, result };"],
  ['an old client needs no handshake', M, "if (!this.#initialized) throw new RpcError(-32600, 'Send initialize first, or name a protocol version in _meta');", ''],
  ['a long line is kept', M, 'if (size > maxLineBytes && !skipping)', 'if (false)'],
  ['a failed read is no gap', I, 'if (FINAL.has(answer.code)) stopped = answer.code; return gap(answer.code);', 'return null;'],
];

const root = new URL('../../../', import.meta.url).pathname;
const work = mkdtempSync(join(tmpdir(), 'connector-mutants-'));
/** The quick files first. The first failing test ends the run, because one is enough. */
const FILES = ['testing/parts', 'testing/connector', 'mcp/mcp', 'testing/docs', 'inventory/inventory'];
const passes = (dir: string, file: string): Promise<boolean> => new Promise((resolve) => {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', './test/support/offline.ts', `packages/cloudflare-connector/${file}.test.ts`], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000 });
  let failed = false;
  child.stdout.on('data', (text) => { if (/^\s*not ok /m.test(String(text)) && !failed) { failed = true; child.kill('SIGKILL'); } });
  child.on('close', (status) => resolve(!failed && status === 0));
});
const run = async (dir: string, first?: string): Promise<boolean> => {
  for (const file of [...FILES].sort((a, b) => Number(b === first) - Number(a === first))) if (!(await passes(dir, file))) return false;
  return true;
};
const copy = (name: string): string => {
  const dir = join(work, name);
  for (const part of ['package.json', 'tsconfig.json', 'src', 'security', 'contracts', 'test', 'packages']) cpSync(join(root, part), join(dir, part), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
  return dir;
};
try {
  if (!(await run(copy('original')))) throw new Error('the tests fail without any mutation');
  const queue = MUTANTS.map((m, i) => ({ m, i }));
  const survived: string[] = [];
  await Promise.all(Array.from({ length: Math.max(1, availableParallelism() - 1) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [what, file, from, to] = next.m;
      const dir = copy(String(next.i));
      const path = join(dir, 'packages/cloudflare-connector', file);
      const source = readFileSync(path, 'utf8');
      if (source.split(from).length !== 2) throw new Error(`the mutation "${what}" does not match exactly one place`);
      writeFileSync(path, source.replace(from, () => to));
      if (await run(dir, file === I ? 'inventory/inventory' : file === M ? 'mcp/mcp' : [D, H, K].includes(file) ? 'testing/parts' : 'testing/connector')) survived.push(what);
      rmSync(dir, { recursive: true, force: true });
    }
  }));
  console.log(`${MUTANTS.length - survived.length} of ${MUTANTS.length} mutants were caught`);
  for (const what of survived) console.log(`survived: ${what}`);
  process.exitCode = survived.length ? 1 : 0;
} finally { rmSync(work, { recursive: true, force: true }); }
