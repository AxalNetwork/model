/**
 * Breaks one guard at a time in a temporary copy and expects a test to fail. A mutant that survives is
 * a guard that nothing tests.
 *
 *   node packages/cloudflare-connector/testing/mutate.ts                 all of them
 *   node packages/cloudflare-connector/testing/mutate.ts '<what>' ...    only these
 *   node packages/cloudflare-connector/testing/mutate.ts --check         only whether each still fits the code
 */
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';

const Q = 'security/quota.ts', L = 'host/ledger-port.ts', A = 'security/access.ts', N = 'mcp/tools.ts', G = 'host/engine-port.ts', Y = 'mcp/discovery.ts', C = 'architecture/connector.ts', P = 'security/profile.ts', R = 'security/response.ts', K = 'security/cursor.ts', H = 'transport/http.ts', M = 'mcp/server.ts', D = 'architecture/define.ts', I = 'inventory/inventory.ts', T = 'security/rate.ts', V = 'security/credentials.ts', X = 'security/vault.ts', J = 'architecture/host-records.ts', E = 'tools/qualification.ts', B = 'tools/replay.ts', B2 = 'mcp/stdio.ts', F = 'security/state-file.ts', O = 'security/policy.ts';
/** What is broken, the file, the text to replace and its replacement. */
const MUTANTS: readonly [string, string, string, string][] = [
  ['the input schema is not checked', C, "if (!validatorsOf(op).input(given)) refuse('INPUT_INVALID');", ''],
  ['the authorization verdict is ignored', C, 'if (!verdict.allowed) return refuse(authorityCode(verdict.code));', "if (!verdict.allowed) verdict.code; const v = verdict as { receipt?: string }; void v;"],
  ['authority is not checked again after a page', C, "      check();\n      const got", '      const got'],
  ['authority is not checked before a new attempt', C, '      check();\n      try {', '      if (attempt === 1) check();\n      try {'],
  ['the credential account is not compared', A, 'claims.accountId !== target.accountId', 'false'],
  ['a credential may write', A, '!claims.permissionGroups.every(isReadGroup)', 'false'],
  ['a credential may lack the permission', A, '!op.permission.anyOf.some((g) => claims.permissionGroups.includes(g))', 'false'],
  ['an expired credential works', A, "(claims.expiresAt !== null && !(Date.parse(claims.expiresAt) > nowMs))", 'false'],
  ['an echoed credential passes', C, "if (credential.length > 0 && Buffer.from(answer.body).includes(credential)) return refuse('RESPONSE_UNSAFE');", ''],
  ['a rate limit is not remembered', C, 'scope.block(ms);', ''],
  ['Retry-After is ignored', T, "text !== undefined && /^\\d{1,6}$/.test(text.trim()) ? Number(text) * 1000 : RATE_WINDOW_MS", 'RATE_WINDOW_MS'],
  ['an empty allowance is ignored', T, 'left && Number(left[1]) === 0 ?', 'left && false ?'],
  ['the own request ceiling is gone', T, 'return at === null ? 0 : at + windowMs - now;', 'return at === null ? 0 : 0;'],
  ['the page limit is gone', C, "if (next && next.page > limits.maxPages) return refuse('PAGINATION_LIMIT');", ''],
  ['a repeated cursor is followed', C, "else if (provider === state.provider) return refuse('RESPONSE_MALFORMED');", ''],
  ['an overfull page passes', C, "if (seen > size) return refuse('RESPONSE_DRIFT');", ''],
  ['a wrong page number passes', C, "if (echoed !== undefined && echoed !== state.page) return refuse('RESPONSE_MALFORMED');", ''],
  ['the size asked for decides the end', C, 'all < Number(total)', 'state.page * size < Number(total)'],
  ['a short page is taken for the end', C, ': seen > 0;', ': seen === size;'],
  ['a repeated page passes', C, "if (last !== null && last === state.last) return refuse('RESPONSE_MALFORMED');", ''],
  ['an early empty page passes', C, "if (more && seen === 0) return refuse('RESPONSE_MALFORMED');", ''],
  ['a named listing gives a cursor', C, 'if (listed) state = null;', ''],
  ['a named listing reads one page only', C, 'while (listed && state && items.length < scope.length)', 'while (false)'],
  ['a timeout does not end the call', C, 'response = await Promise.race([exchange, stopped]);', 'response = await exchange;'],
  ['a late credential is used', C, "        if (stop.signal.aborted) return refuse(why);\n        mine.dispatch();", '        mine.dispatch();'],
  ['the number of calls is not limited', C, "if (running >= limits.maxConcurrent) refuse('BUSY', 1000);", ''],
  ['a slot is never freed', C, 'if (held) running -= 1;', ''],
  ['a failed envelope passes', C, "return answer['success'] === false ? refuse('PROVIDER_REFUSED', null, codes) : refuse('RESPONSE_DRIFT');", 'return answer;'],
  ['the byte limit is gone', C, "if (body.byteLength > limits.maxBytes) refuse('RESPONSE_TOO_LARGE');", ''],
  ['a failed audit still answers', C, "catch { code = 'INTERNAL'; }", 'catch { /* ignored */ }'],
  ['discovery ignores the authority', C, '&& granted(op, t);', '&& (granted(op, t) || true);'],
  ['a lapsed credential is checked without a grant', C, "=== null && registry.operations.some((op) => granted(op, t))", '=== null'],
  ['a list checks every credential again', C, "credentials.describe(t.credentialRef) === null && registry", 'registry'],
  ['an idle session gets no tools', M, "if (method === 'tools/list') await this.#connector.refresh?.(signal);", ''],
  ['an idle session cannot call', N, "if (!found && connector.refresh)", 'if (false && connector.refresh)'],
  ['a check that is told to pause does not pause the reads', V, 'if (ms > 0) this.#scopeOf(m).block(ms);', ''],
  ['a check takes no place in the rate', V, "if (this.#scopeOf(m).reserve('check', kind) > 0) return unavailable('the provider asked for a pause');", ''],
  ['a failed check is repeated at once', V, 'this.#o.clock.nowMs() < entry.retryAtMs', 'false'],
  ['failed checks do not wait longer', V, '1000 * 2 ** Math.min(entry.failures - 1, 6)', '1000'],
  ['a check may hang', V, 'return await Promise.race([work, ended]);', 'return await work;'],
  ['a state file of a later version is used', F, 'if (found() > version)', 'if (found() > version + 9)'],
  ['a bucket metric ignores the jurisdiction', P, "p.prefixed && jurisdiction !== 'default' ? `${jurisdiction}_${found}` : found", 'found'],
  ['a bucket name may pretend to be a jurisdiction', P, "if (p.kind === 'r2' && found.includes('_')) return null;", ''],
  ['a metric of another jurisdiction passes', R, "if (!v.startsWith(prefix) || v.slice(prefix.length).includes('_')) return refuse('RESPONSE_SCOPE');", ''],
  ['the project is not compared', C, "if (authorization.project !== profile.project) throw new Error('the authorization belongs to another project');", ''],
  ['the cursor ignores the principal', C, 'cursor: 2, binding: authorization.binding, ', 'cursor: 2, '],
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
  ['one credential serves two accounts', P, "if (other.accountId !== t.accountId) bad(`the credential of ${t.alias} is used for two accounts`);", ''],
  ['one credential serves two environments', P, "if (other.environment !== t.environment) bad(`the credential of ${t.alias} is used for two environments`);", ''],
  ['two projects use one credential', P, "bad('two projects use the same credential');", ';'],
  ['a foreign account in an answer passes', R, "if (op.result.account !== undefined && at(item, op.result.account) !== target.accountId) return refuse('RESPONSE_SCOPE');", ''],
  ['another resource in an answer passes', R, "if (wanted !== null && key !== wanted) return refuse('RESPONSE_SCOPE');", ''],
  ['a hidden reference is shown', R, 'if (inScope(c.target, f.kind, f.by, v, typeof place === \'string\' ? place : undefined)) return', 'if (true) return'],
  ['a credential in the data passes', R, "return refuse('RESPONSE_UNSAFE');", 'flags.add(\'X\');'],
  ['hidden characters pass', R, "value.replace(UNSEEN, '\\ufffd')", 'value'],
  ['broken UTF-8 passes', R, '{ fatal: true }', '{ fatal: false }'],
  ['a path may contain dots', H, ' || url.pathname !== `${BASE}${path}`', ''],
  ['redirects are followed', H, "redirect: 'error'", "redirect: 'follow'"],
  ['an endless body is read', H, 'if (size > maxBytes)', 'if (false)'],
  ['a write can be registered', D, "if (op.effect !== 'read' || op.idempotent !== true) return 'only idempotent reads can be registered';", ''],
  ['an account input can be registered', D, 'if (/account|token|credential|secret|sql|url|path|method|header|graphql/i.test(name))', 'if (false)'],
  ['a path outside the account can be registered', D, 'if (!r.path.startsWith(`/${op.scope}s/{${root}}`)', 'if (false'],
  ['a cancelled call answers', M, 'return stop.signal.aborted ? null : response(id, result);', 'return response(id, result);'],
  ['an old client needs no handshake', M, "if (!this.#initialized) throw new RpcError(-32600, 'Send initialize first, or name a protocol version in _meta');", ''],
  ['a client that does not take replies stops nothing', B2, 'if (!more) this.#blocked = true;', 'void more;'],
  ['a drain is not noticed', B2, 'this.#blocked = false; this.#write();', ''],
  ['replies have no limit of bytes', B2, ' && this.#bytes + (running + 1) * this.#limits.message <= this.#limits.bytes', ''],
  ['replies have no limit of number', B2, 'this.#count + running < this.#limits.count && ', ''],
  ['running calls take no room', B2, 'this.#bytes + (running + 1) *', 'this.#bytes +'],
  ['a written reply counts as taken', B2, "const more = this.#output.write(bytes, (error) => {\n        this.#count -= 1; this.#bytes -= bytes.length;", "this.#count -= 1; this.#bytes -= bytes.length;\n      const more = this.#output.write(bytes, (error) => {"],
  ['reading goes on without a limit', B2, 'if (full()) await', 'if (false) await'],
  ['a cancelled call that waits runs', B2, 'waitingBytes -= waiting[at]!.size; waiting.splice(at, 1); asked -= 1;', ''],
  ['a cancelled reply is sent', B2, 'replies.drop(id); asked -= 1;', ''],
  ['an id is free while its reply waits', B2, 'running.has(id) || replies.has(id) || ', 'running.has(id) || '],
  ['an id is free while its call waits', B2, " || waiting.some((e) => 'message' in e && e.id === id)", ''],
  ['the end of the input drops what waits', B2, 'waiting.length === 0 && replies.waiting === 0', 'replies.waiting === 0'],
  ['calls go on after the end', B2, '  waiting.length = 0;\n  session.close();', ''],
  ['a client that never reads delays the end for ever', B2, 'late = true; changed();', 'changed();'],
  ['work goes on when the output is broken', B2, 'ended = true; session.close(); input.destroy();', ''],
  ['all ready messages start in one turn', B2, "if (running.size < maxInFlight && replies.room(running.size)) { const next", 'while (waiting.length && running.size < maxInFlight && replies.room(running.size)) { const next'],
  ['the size of a whole message is not checked', M, 'if (bytes <= maxBytes) return', 'if (bytes <= Infinity) return'],
  ['only one copy of a result counts', M, 'const text = JSON.stringify(answer), bytes = Buffer.byteLength(text)', "const text = JSON.stringify(answer), bytes = Buffer.byteLength(text) - Buffer.byteLength(JSON.stringify((answer['result'] as Json | undefined)?.['structuredContent'] ?? ''))"],
  ['characters count instead of bytes', M, 'bytes = Buffer.byteLength(text), maxBytes', 'bytes = text.length, maxBytes'],
  ['any id is repeated', M, 'v.length <= MAX_ID && Buffer.byteLength(JSON.stringify(v)) <= MAX_ID', 'true'],
  ['a call checks every tool again', N, "typeof name === 'string' ? offered(connector, options, name)[0]", "typeof name === 'string' ? offered(connector, options).find((d) => toolName(d.operation.id) === name)"],
  ['a name in a list is a name', N, "typeof name === 'string' ? offered(connector, options, name)[0]", 'name !== undefined ? offered(connector, options, String(name))[0]'],
  ['a wrapped connector shows more', N, 'connector.discover(wanted).filter((d) => wanted(d.operation.id))', 'connector.discover(wanted)'],
  ['discovery of some looks at all', C, 'if (!wanted(op.id)) return [];', ''],
  ['the rate is taken before the budget is asked', C, 'const mine = ticket = admit();', 'paced({ rate: null } as Used, () => scopeFor(r.target).reserve(kindOf(op), op.id)); const mine = ticket = admit();'],
  ['a long line is kept', B2, 'if (size > maxLineBytes && !skipping)', 'if (false)'],
  ['a failed read is no gap', I, 'if (FINAL.has(answer.code)) stopped = answer.code; return gap(answer.code);', 'return null;'],
  ['clients get a host registry', D, "if (registry.audience !== audience)", "if (audience === 'host' && registry.audience !== audience)"],
  ['a host reader takes client operations', D, "if (registry.audience !== audience)", "if (audience === 'client' && registry.audience !== audience)"],
  ['a token manager serves clients', A, "op.exposure !== 'host' && claims.permissionGroups.some(manages)", 'false'],
  ['the zones of a credential are ignored', A, "if (params['zone_id'] !== undefined && claims.zones", "if (false && claims.zones"],
  ['the jurisdictions of a credential are ignored', A, "if (params['jurisdiction'] !== undefined && claims.jurisdictions", "if (false && claims.jurisdictions"],
  ['a refusal is tried again', C, '!REPEATABLE.has(error.code) || ', ''],
  ['a long pause is waited out', C, 'if (wait > retry.maxWaitMs) throw error;', ''],
  ['the rate is not reserved', C, 'paced(used, () => scopeFor(target).reserve(kindOf(op), op.id));', ''],
  ['a connector starts without a budget', C, "throw new AxalError('BUDGET_REQUIRED', 'a connector does not start without a request budget');", ';'],
  ['a refused budget is ignored', C, "if (!place.ok) { used.refusal = place.code; return refuse('BUDGET_EXHAUSTED'); }\n    const { id } = place;", "const id = place.ok ? place.id : '';"],
  ['a new attempt is not admitted', C, 'signal, () => admit(attempt)); }', "signal, () => (attempt === 1 ? admit(attempt) : { dispatch: () => true, answered() {}, end() {} })); }"],
  ['a next page is not admitted', C, '(attempt) => takeTicket(op, r, receipt, page, attempt, used)', '(attempt) => (page === 1 ? takeTicket(op, r, receipt, page, attempt, used) : { dispatch() {}, answered() {}, end() {} })'],
  ['one admission sends twice', C, "if (over || begun) refuse('INTERNAL');", ''],
  ['a lost answer gives its place back', C, "outcome = 'unknown'; used.requests += 1;", 'used.requests += 1;'],
  ['a budget is not settled', C, 'budget.settle(id, outcome);', ''],
  ['a budget fault is tried again', C, "used.refusal = 'BUDGET_UNAVAILABLE'; return refuse('INTERNAL');", "used.refusal = 'BUDGET_UNAVAILABLE'; throw new Error('x');"],
  ['a limit is opened again with more', Q, "(known['max'] !== maxRequests || known['closed'] !== 0)", "known['closed'] !== 0"],
  ['a full quota admits', Q, "return { ok: false, code: 'QUOTA_EXHAUSTED' };", ';'],
  ['unknown requests are not counted', Q, "WHERE state <> 'not_sent') AS counted", "WHERE state IN ('open', 'answered')) AS counted"],
  ['open requests are not counted', Q, "WHERE state <> 'not_sent') AS counted", "WHERE state IN ('unknown', 'answered')) AS counted"],
  ['a closed quota admits', Q, "if (quota['closed'] !== 0) return", 'if (false) return'],
  ['processes write into a file at once', F, "this.#db.exec('BEGIN IMMEDIATE');\n    try { const value = work(); this.#db.exec('COMMIT'); return value; }", 'try { return work(); }'],
  ['a late refund is taken', Q, "(state === 'unknown' && outcome === 'answered')", "state === 'unknown'"],
  ['a quota ignores the environment', Q, 's.accountId, s.environment, s.binding', 's.accountId, s.binding'],
  ['a quota ignores the grant', Q, 's.environment, s.binding]', 's.environment]'],
  ['a request without money keeps going', L, "if (error instanceof AxalError) return { ok: false, code: error.code };", 'if (error instanceof AxalError) return place;'],
  ['a request without money keeps its place', L, "quota.settle(place.id, 'not_sent');", ''],
  ['a lost answer frees its money', L, "if (outcome === 'unknown') ledger.markUnknown", 'if (false) ledger.markUnknown'],
  ['a request is reserved twice for one price', L, "if (status !== 'created')", 'if (false)'],
  ['a credential check is free', V, "if (!place.ok) return unavailable('the budget allows no check of the credential');", "if (!place.ok) return send();"],
  ['a credential serves another project', A, '(claims.project ?? project) !== project', 'false'],
  ['a credential serves another environment', A, '(claims.environment ?? target.environment) !== target.environment', 'false'],
  ['a rotation moves a credential', V, "return bad('a credential stays with its project, environment and account');", ';'],
  ['anything from the vault is a token', V, "if (!isSecret(secret)) return unavailable('the vault did not return a token');", ''],
  ['a window has no limit', C, "if (!(span > 0 && span <= op.window.maxMs)) refuse('INPUT_INVALID');", ''],
  ['the provider refusal is not reported', C, 'credentials.rejected?.(credentialRef);', ''],
  ['a hanging verification hangs the call', C, 'await Promise.race([work, stopped]);', 'await work;'],
  ['a tool cursor outlives its list', Y, ', list: digest };', ' };'],
  ['a tool cursor works in every session', Y, 'randomBytes(32)', 'Buffer.alloc(32)'],
  ['a tool cursor never ends', Y, 'this.#box.open(cursor as string, context, now)', 'this.#box.open(cursor as string, context, 0)'],
  ['a page may be over its limit', Y, 'if (size + more > maxBytes) break;', ''],
  ['the limit forgets the cursor', Y, "digest, nextCursor: this.#box.seal({ next: longest, expiresAt }, context) }", 'digest, nextCursor: null }'],
  ['a page may have more tools', Y, 'limits.maxTools ?? Infinity', 'Infinity'],
  ['a cursor opens without pages', Y, 'if (cursor !== undefined && (!limits ||', 'if (cursor !== undefined && ('],
  ['a tool outside the task can be called', N, 'offered(connector, options, name)[0]', 'offered(connector, options.pins ? { pins: options.pins } : {}, name)[0]'],
  ['a list over its limit is given', N, 'if (choice.maxBytes !== undefined && bytes > choice.maxBytes)', 'if (false)'],
  ['one approval serves many reads', G, ' && grant.maxUses !== 1)', ' && false)'],
  ['a grant for many reads is shown', G, 'return grant.maxUses === 1 && ', 'return '],
  ['a copied registry changes its audience', D, "if (!built.has(registry))", 'if (false)'],
  ['a host registry serves clients', D, 'if (registry.audience !== audience)', 'if (false)'],
  ['a new tool is offered without a pin', N, '(!o.pins || Object.hasOwn(o.pins, name)) && ', ''],
  ['a changed tool is called', N, "options.pins && options.pins[String(name)] !== toolPin(found.operation)", 'false'],
  ['a server starts with changed tools', M, 'if (changed.length)', 'if (false)'],
  ['records become JSON', J, "toJSON(): never { throw new AxalError('HOST_ONLY', 'host-only records do not become JSON'); }", ''],
  ['records are printed', J, "[inspect.custom](): string { return '[host-only records]'; }", '[inspect.custom](): unknown { return this.#items; }'],
  ['records are shared and not copied', J, 'structuredClone(this.#items)', 'this.#items'],
  ['a host operation goes into any registry', D, "if ((op.exposure ?? 'client') !== audience)", 'if (false)'],
  ['a host operation may use a client capability', D, "if (host !== (op.capability === HOST_CAPABILITY) || host !== (op.risk === 'security'))", 'if (false)'],
  ['any POST body can be registered', D, '    if (post) return post;', ''],
  ['any jurisdiction may be asked', P, "if (!(jurisdictionsOf(target) as readonly string[]).includes(jurisdiction)) return null;", ''],
  ['buckets of all jurisdictions are one', P, "scope.filter((e) => jurisdictionOf(e) === jurisdiction)", 'scope'],
  ['a whole account needs no word', P, ' || (op.accountWide && target.accountWide !== true)', ''],
  ['two projects share a whole account', P, "bad('a project claims a whole account that another project uses');", ''],
  ['an answer of another jurisdiction passes', R, "v === asked ? asked : refuse('RESPONSE_SCOPE');", 'true ? asked : asked;'],
  ['any jurisdiction goes into the header', H, '!(JURISDICTIONS as readonly string[]).includes(jurisdiction)', 'false'],
  ['the signature is not checked', V, "if (owner?.asymmetricKeyType !== 'ed25519' || !verify(null, signedBytes(m), owner, Buffer.from(signature, 'base64url')))", 'if (!owner)'],
  ['a manifest may write', V, "if (!m.permissionGroups.every(isReadGroup)) return bad('the manifest names a permission that can write');", ''],
  ['an old manifest is valid', V, "if (from > now || to <= now || to <= from) return bad('the manifest is not valid now');", ''],
  ['a rollback is accepted', V, 'm.revision < this.#state.revision(m.credentialRef) || ', ''],
  ['a revoked token comes back', V, "if (this.#state.isRevoked(m.tokenId)) return bad('the token was revoked');", ''],
  ['any token id passes', V, "at(answer, 'result.id') !== m.tokenId || ", ''],
  ['an inactive token passes', V, " || at(answer, 'result.status') !== 'active'", ''],
  ['an expired token passes', V, ' || (expiresMs !== null && expiresMs <= now)', ''],
  ['a token works too early', V, '(from !== null && from > now) || ', ''],
  ['evidence may be old', V, '!(age >= 0 && age <= (this.#o.maxEvidenceAgeMs ?? 24 * 60 * 60_000)) || ', ''],
  ['evidence may name other permissions', V, '!same(e.permissionGroups, m.permissionGroups) || ', ''],
  ['a lease outlives the manifest', V, 'parseUtc(m.expiresAt), checked', 'checked'],
  ['a lease outlives the token', V, ', checked.expiresMs ?? Infinity)', ')'],
  ['a lease never ends', V, "return lease.expiresMs > this.#o.clock.nowMs() ? 'active' : 'expired';", "return 'active';"],
  ['a refused renewal keeps the lease', V, 'if (isRefusal(error)) entry.lease = null;', ''],
  ['a changed secret is used', V, ' || this.#fingerprint(secret) !== entry.lease?.fingerprint', ''],
  ['another process may use an old revision', V, "if (this.#state.revision(m.credentialRef) > m.revision) return 'superseded';", ''],
  ['a slow vault beats a revocation', V, "this.#entries.get(credentialRef) !== entry || this.#stateOf(entry) !== 'active' || ", ''],
  ['another policy may start', T, 'if (known.digest !== digest) throw', 'if (false) throw'],
  ['an older policy may start', T, 'if (known.policy.revision > policy.revision) throw', 'if (false) throw'],
  ['a start changes the policy', T, 'if (known.policy.revision < policy.revision) throw new AxalError(', 'if (known.policy.revision < policy.revision) { this.#write({ policy, digest }); return; } if (false) throw new AxalError('],
  ['an old process goes on after a change', T, "?.['digest'] !== digest) throw", "?.['digest'] === '') throw"],
  ['a policy changes in a window that is in use', T, 'if (wait > 0) throw new AxalError(\'RATE_POLICY_ACTIVE\'', 'if (false) throw new AxalError(\'RATE_POLICY_ACTIVE\''],
  ['only the new window has to be quiet', T, 'Math.max(policy.windowMs, known.policy.windowMs)', 'known.policy.windowMs'],
  ['a change may start from any policy', T, '!known || known.digest !== from', '!known'],
  ['a group takes the account of another', T, "if (this.#file.sql('SELECT 1 FROM covers WHERE account = ? AND environment = ?').get(s.accountId, s.environment)) throw", 'if (false) throw'],
  ['the text of the policy is believed', T, "if (digest !== row['digest'] || policy.revision !== row['revision'] || policy.rateGroup !== rateGroup) return", 'if (false) return'],
  ['the places in the file are not compared', T, 'if (covered.join() !== policy.scopes', 'if (covered.length < 0 && covered.join() !== policy.scopes'],
  ['a time in the future is fine', T, 'if (newest > now + SKEW_MS ||', 'if ('],
  ['the structure is not compared', T, "if (there.join('\\n') !== [...TABLES].sort().join('\\n'))", 'if (there.length < 0)'],
  ['a busy file of version 3 is taken over', T, "if (wait > 0) throw new AxalError('STATE_IN_USE'", "if (false) throw new AxalError('STATE_IN_USE'"],
  ['version 3 can go on', T, 'CREATE TABLE sent (moved TEXT) STRICT', 'CREATE TABLE sent (key TEXT, at INTEGER) STRICT'],
  ['queries have no limit of their own', T, "...(kind === 'graphql' ?", '...(false ?'],
  ['a replaced file is used', F, 'if (now !== this.name)', 'if (false)'],
  ['a damaged file is used', F, "!== 'ok') throw", "=== '') throw"],
  ['two policies for one account', O, 'new Set(places).size !== places.length', 'false'],
  ['a window may be shorter than at the provider', O, 'windowMs: whole(RATE_WINDOW_MS,', 'windowMs: whole(1,'],
  ['the connector and the checks may count apart', C, 'credentials.rateIdentity !== rate.identity', 'false'],
  ['a limit in the options is ignored', C, "if (limits && ['requestsPerWindow', 'requestsPerOperation'].some((k) => k in limits)) throw", 'if (false) throw'],
  ['a credential of another group is used', C, 'claims.rateGroup !== scopes.get(target.alias)?.rateGroup', 'false'],
  ['a manifest of another group is installed', V, 'if (this.#scopeOf(m).rateGroup !== m.rateGroup) throw', 'if (false) throw'],
  ['the vault is asked during a pause', V, "if (this.#scopeOf(m).waitMs('check', 'credential.verify') > 0) return", 'if (false) return'],
  ['a failing rate is asked again', C, "return refuse('INTERNAL'); }\n    if (wait", "return refuse('TRANSPORT_FAILED'); }\n    if (wait"],
  ['a refused request counts', T, 'if (ms > 0) return ms;', ''],
  ['a short pause ends a long one', T, 'until = max(until, excluded.until)', 'until = excluded.until'],
  ['the vault takes any name', X, "if (!/^[a-z][a-z0-9-]{1,63}$/.test(secretRef)) return failed();", ''],
  ['the vault passes the environment on', X, 'env: { ...env }', 'env: { ...process.env, ...env }'],
  ['a pass at the time of a failure counts', E, 'pass.r.at <= against.r.at', 'pass.r.at < against.r.at'],
  ['a failed receipt is not a failure', E, 'if (r.record.outcome === \'failed\') return \'failed\';', ''],
  ['a revoked operator key counts', E, '|| r.key.revoked ||', '||'],
  ['a revoked owner key counts', E, ' || byKind.approval.get(r.record.approval)?.key.revoked', ''],
  ['a rejection is ignored', E, 'if (checks.some((v) => v.record.verdict === \'rejected\')) return \'rejected\';', ''],
  ['a revoked validator counts', E, 'checks.some((v) => !v.key.revoked)', 'checks.length > 0'],
  ['the operator checks their own work', E, 'if (key.holder === receipt.key.holder) bad(\'NOT_INDEPENDENT\');', ''],
  ['a validation of other evidence counts', E, 'if (v.evidenceDigest !== receipt.record.evidenceDigest) bad(\'EVIDENCE_DIFFERS\');', ''],
  ['a record from the future counts', E, 'if (at > end) bad(\'TIME_IN_FUTURE\');', ''],
  ['a pass of another definition counts', E, 'r.operationDigest === c.operationDigest && r.toolPin === c.toolPin &&', 'r.toolPin === c.toolPin &&'],
  ['a pass of another tool pin counts', E, ' && r.toolPin === c.toolPin && r.interfaceVersion', ' && r.interfaceVersion'],
  ['a pass of another version counts', E, ' && r.interfaceVersion === INTERFACE_VERSION).map((r): Seen', ').map((r): Seen'],
  ['one piece of evidence serves two receipts', E, 'if (evidence.has(r.evidenceDigest)) bad(\'EVIDENCE_REUSED\');', ''],
  ['evidence ends a moment early', E, 'end - pass.r.at > trust.maxAgeDays', 'end - pass.r.at >= trust.maxAgeDays'],
  ['a signature does not cover the record', E, '\\n${digestOf(record)}`', '`'],
  ['a rehearsal is signed like a live read', E, '/3/${mode}', '/3/'],
  ['any role signs any record', E, 'if (!ROLES[kind].includes(key.role)) bad(\'SIGNER_NOT_ALLOWED\');', ''],
  ['the issues keep the order of the records', E, '[...new Set(issues)].sort()', '[...new Set(issues)]'],
  ['a tie depends on the order of the records', E, '|| (b.r.at === a.r.at && b.r.id < a.r.id)', ''],
  ['a validation before the receipt counts', E, 'if (at < receipt.at) bad(\'BEFORE_RECEIPT\');', ''],
  ['a receipt from another account counts', E, 'approval.scopeDigest !== r.scopeDigest || ', ''],
  ['an approval covers another definition', E, ' && o.operationDigest === r.operationDigest', ''],
  ['an approval has no limit of requests', E, 'if (n > (byKind', 'if (n < 0 && n > (byKind'],
  ['an unchecked refusal is shown', E, '&& judge(r) === \'passed\')', ')'],
  ['a ledger from the future is read', E, 'options.nowMs !== undefined && end > options.nowMs', 'false'],
  ['a pass outweighs a failure through another client', E, '\'conflict\', \'failed\', \'rejected\', \'withdrawn\', \'qualified\',', '\'qualified\', \'conflict\', \'failed\', \'rejected\', \'withdrawn\','],
  ['one key belongs to two people', E, 'if ((holders.get(k.publicKey) ?? k.holder) !== k.holder)', 'if (false)'],
  ['any link is a reference', E, 'if (\'reference\' in record && !publicReference(record.reference))', 'if (false)'],
  ['anybody works under an approval', E, 'approval.operator !== key.holder || ', ''],
  ['a contradiction is not named', E, 'new Set(same.map((s) => s.is)).size > 1', 'false'],
  ['the evidence keeps real names', B, 'return `x${h.slice(0, 16)}`;', 'return value;'],
  ['the evidence keeps texts of errors', B, '? \'not authorized\' : \'\' });', '? \'not authorized\' : String(at(e, \'message\')) });'],
  ['the evidence keeps numbers', B, '(v === 0 ? 0 : Number.isSafeInteger(v) ? 1 : 1.5)', 'v'],
  ['a leak in the evidence is not looked for', B, 'fail(\'REDACTION_LEAK\', \'a value is still in the evidence\');', 'void v;'],
  ['evidence that replays differently is kept', B, 'fail(\'REDACTION_CHANGED\', \'the connector answers differently without the real values\');', ';'],
  ['a replay does not compare the requests', B, 'digestOf(plain(r)) !== digestOf(x.request)', 'false'],
  ['a replay may leave requests over', B, 'if (wrong || used !== b.exchanges.length)', 'if (wrong)'],
  ['evidence of the mock counts as live', B, 'if (b.synthetic !== (mode === \'fixture\')) fail(', 'if (false) fail('],
  ['a receipt may name other evidence', B, 'if (bundleDigest(b) !== claim.evidenceDigest) fail(', 'if (false) fail('],
  ['evidence for another operation counts', B, 'b.operation !== claim.operation || ', ''],
  ['evidence of an old definition counts', B, 'digest !== b.operationDigest || ', ''],
  ['a receipt may count other requests', B, 'if (b.exchanges.length !== claim.requests) fail(', 'if (false) fail('],
  ['a failed read verifies as a pass', B, 'b.seen.some((s) => !s.ok) || ', ''],
  ['the validator does not replay', B, 'if (digestOf(await rerun(b)) !== digestOf(b.seen)) fail(', 'if (false) fail('],
  ['a short key makes the stand-ins', B, 'if (key.byteLength < 32)', 'if (false)'],
  ['a jurisdiction that was not asked is no gap', I, 'if (!(j in r2)) coverageGaps.push(', 'if (false) coverageGaps.push('],
  ['an unknown binding is no gap', I, 'if (!COVERED.has(String(b[\'type\'])))', 'if (false)'],
];

const root = new URL('../../../', import.meta.url).pathname;
const work = mkdtempSync(join(tmpdir(), 'connector-mutants-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));
/** The quick files first. The package test is left out: it is slow and guards the packing, not these rules. The first failing test ends the run, because one is enough. */
const FILES = ['testing/jurisdiction', 'testing/budget', 'security/host-state', 'security/rate-policy', 'tools/qualification', 'testing/programme', 'mcp/compatibility', 'mcp/discovery', 'mcp/stdio', 'mcp/small-model', 'testing/boundary', 'testing/parts', 'testing/connector', 'mcp/mcp', 'testing/reads', 'security/credentials', 'testing/docs', 'inventory/inventory', 'testing/contract-matrix'];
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
  for (const part of ['package.json', 'tsconfig.json', 'src', 'security', 'contracts', 'test', 'packages', 'eval']) cpSync(join(root, part), join(dir, part), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
  return dir;
};
try {
  // Before anything slow runs: a mutation that no longer fits the code would test nothing.
  const stale = MUTANTS.filter(([, file, from]) => readFileSync(join(root, 'packages/cloudflare-connector', file), 'utf8').split(from).length !== 2);
  if (stale.length) throw new Error(`these mutations do not match exactly one place: ${stale.map(([what]) => what).join('; ')}`);
  if (process.argv.includes('--check')) { console.log(`${MUTANTS.length} mutations fit the code`); process.exit(0); }
  if (!(await run(copy('original')))) throw new Error('the tests fail without any mutation');
  const only = process.argv.slice(2);
  const queue = MUTANTS.map((m, i) => ({ m, i })).filter(({ m }) => !only.length || only.includes(m[0]));
  const total = queue.length;
  const survived: string[] = [];
  await Promise.all(Array.from({ length: Math.max(1, availableParallelism() - 1) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [what, file, from, to] = next.m;
      const dir = copy(String(next.i));
      const path = join(dir, 'packages/cloudflare-connector', file);
      const source = readFileSync(path, 'utf8');
      writeFileSync(path, source.replace(from, () => to));
      if (await run(dir, /Retry-After|empty allowance/.test(what) ? 'testing/connector' : /^a check (that is told|takes no place)/.test(what) ? 'security/host-state' : /short pause/.test(what) ? 'security/credentials' : file === Q || file === L || /budget|admi|check is free|late credential/.test(what) ? 'testing/budget' : file === E ? 'tools/qualification' : file === B ? 'testing/programme' : file === I ? 'inventory/inventory' : file === B2 || /whole message|one copy|characters count|any id/.test(what) ? 'mcp/stdio' : /checks every tool|name in a list|shows more/.test(what) ? 'mcp/small-model' : file === M ? 'mcp/mcp' : file === Y || /outside the task|over its limit/.test(what) ? 'mcp/discovery' : file === N ? 'mcp/compatibility' : file === G || file === A || file === R ? 'testing/boundary' : [D, H, K].includes(file) ? 'testing/parts' : [T, F, O].includes(file) || /policy|in the options|count apart|another group|during a pause|failing rate/.test(what) ? 'security/rate-policy' : [V, X].includes(file) ? 'security/credentials' : file === J ? 'testing/reads' : 'testing/connector')) survived.push(what);
      rmSync(dir, { recursive: true, force: true });
    }
  }));
  console.log(`${total - survived.length} of ${total} mutants were caught`);
  for (const what of survived) console.log(`survived: ${what}`);
  process.exitCode = survived.length ? 1 : 0;
} catch (error) { console.error(String((error as Error).message)); process.exitCode = 1; }
