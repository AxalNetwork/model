import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { rowTies, traceWorkflow, type RowTie } from '../index.ts';
import { blobsOf, conventions, readTree, STUDIO } from './helpers.ts';

// `held` with complete evidence has to be shown. Each near miss here was read by hand, and 51 of them were once called held.
const bench = new Workbench();
after(() => bench.remove());
const TREE = readTree(STUDIO);
const R = 'cloudflare-worker/src/routes/research.ts';
const S = 'const user = await requireAuth(c);';
const A = "c.req.param('answer')";
const DEL = (v: string, sql = 'DELETE FROM research_answers WHERE id = ?') => `await c.env.DB.prepare('${sql}').bind(${v}).run();`;
const P = "c.req.param('project')";
const GUARD = `if (!(await canReadProject(c.env, ${P}, user))) return c.json({ code: 'project_not_found' }, 404);`;
const MINE = (v = A, u = 'user.id') => `await c.env.DB.prepare('SELECT id FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(${v}, ${u}).first()`;
const NO = "return c.json({ code: 'answer_not_found' }, 404)";
/** Whether the source holds the row to who asks, and the handler that shows or misses it. */
const CASES: Record<string, [held: boolean, body: string]> = {
  // controls
  ctlInline: [true, `${S} const mine = ${MINE()}; if (!mine) ${NO}; ${DEL(A)}`],
  ctlMark: [true, `${S} const row = await c.env.DB.prepare('SELECT id, owner_user_id FROM research_answers WHERE id = ?').bind(${A}).first(); if (!row || row.owner_user_id !== user.id) ${NO}; ${DEL('row.id')}`],
  // Aliasing and values
  aliasReassigned: [false, `${S} let id = ${A}; const mine = ${MINE('id')}; if (!mine) ${NO}; id = c.req.query('id'); ${DEL('id')}`],
  objReassigned: [false, `${S} const b = await c.req.json(); const mine = ${MINE('b.id')}; if (!mine) ${NO}; b.id = b.other; ${DEL('b.id')}`],
  closureLater: [false, `${S} let id = ${A}; const go = async () => { ${DEL('id')} }; const mine = ${MINE('id')}; if (!mine) ${NO}; id = c.req.query('x'); await go();`],
  destructDefault: [false, `${S} const { id = c.req.query('id') } = { id: undefined }; const mine = ${MINE()}; if (!mine) ${NO}; ${DEL('id')}`],
  spreadOver: [false, `${S} ${GUARD} const o = { project: ${P}, ...(await c.req.json()) }; ${DEL('o.project', 'DELETE FROM research_answers WHERE project_id = ?')}`],
  branchJoin: [false, `${S} let id; if (c.req.query('a')) id = ${A}; else id = c.req.query('b'); const mine = ${MINE()}; if (!mine) ${NO}; ${DEL('id')}`],
  computedNames: [false, `${S} const k1 = 'a' + user.role, k2 = 'b' + user.role; const mine = ${MINE('c.req.query(k1)')}; if (!mine) ${NO}; ${DEL('c.req.query(k2)')}`],
  loopIds: [false, `${S} const { ids, all } = await c.req.json(); for (const id of ids) { const mine = ${MINE('id')}; if (!mine) ${NO}; } for (const id of all) { ${DEL('id')} }`],
  promiseAll: [false, `${S} const [mine, other] = await Promise.all([c.env.DB.prepare('SELECT id FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(${A}, user.id).first(), c.env.DB.prepare('SELECT id FROM research_answers WHERE id = ?').bind(c.req.query('b')).first()]); if (!mine) ${NO}; ${DEL('other.id')}`],
  // Where a refusal stands
  afterWrite: [false, `${S} ${DEL(A)} const mine = ${MINE()}; if (!mine) ${NO};`],
  optionalQuery: [false, `${S} if (c.req.query('strict')) { const mine = ${MINE()}; if (!mine) ${NO}; } ${DEL(A)}`],
  optionalAnd: [false, `${S} const b = await c.req.json(); const mine = ${MINE()}; if (!mine && b.strict) ${NO}; ${DEL(A)}`],
  swallowed: [false, `${S} try { const mine = ${MINE()}; if (!mine) throw new Error('Unauthorized'); } catch { console.log('ignored'); } ${DEL(A)}`],
  inCallback: [false, `${S} const check = [${A}].map(async (id) => { const mine = ${MINE(A)}; if (!mine) ${NO}; }); console.log(check.length); ${DEL(A)}`],
  inverted: [false, `${S} const mine = ${MINE()}; if (mine) return c.json({ code: 'forbidden' }, 403); ${DEL(A)}`],
  invertedMark: [false, `${S} const row = await c.env.DB.prepare('SELECT id, owner_user_id FROM research_answers WHERE id = ?').bind(${A}).first(); if (row.owner_user_id === user.id) return c.json({ code: 'own_answer' }, 403); ${DEL('row.id')}`],
  invertedOr: [false, `${S} const b = await c.req.json(); const used = ${MINE()}; if (!b.title || used) return c.json({ code: 'already_used' }, 409); ${DEL(A)}`],
  markAndState: [false, `${S} const row = await c.env.DB.prepare('SELECT id, owner_user_id, answer FROM research_answers WHERE id = ?').bind(${A}).first(); if (row.owner_user_id !== user.id && row.answer === 'locked') return c.json({ code: 'forbidden' }, 403); ${DEL('row.id')}`],
  markForce: [false, `${S} const b = await c.req.json(); const row = await c.env.DB.prepare('SELECT id, owner_user_id FROM research_answers WHERE id = ?').bind(${A}).first(); if (row.owner_user_id !== user.id && !b.force) return c.json({ code: 'forbidden' }, 403); ${DEL('row.id')}`],
  noAwait: [false, `${S} if (!canReadProject(c.env, ${P}, user)) return c.json({ code: 'project_not_found' }, 404); ${DEL(P, 'DELETE FROM research_answers WHERE project_id = ?')}`],
  tryHelper: [false, `${S} try { await mustOwn(c.env, ${A}, user.id); } catch (e) { console.log(e); } ${DEL(A)}`],
  catchHelper: [false, `${S} await mustOwn(c.env, ${A}, user.id).catch(() => null); ${DEL(A)}`],
  ctlHelper: [true, `${S} await mustOwn(c.env, ${A}, user.id); ${DEL(A)}`],
  helperIgnoredOk: [false, `${S} const r = await loadOwn(c.env, ${A}, user.id); console.log(r.ok); ${DEL(A)}`],
  helperIgnoredNull: [false, `${S} const r = await nullOwn(c.env, ${A}, user.id); console.log(r); ${DEL(A)}`],
  helperIgnoredFirstOf: [false, `${S} const r = await loadOwn(c.env, ${A}, user.id); if (!r.ok) console.log('not mine'); ${DEL(A)}`],
  shadowedRefusal: [false, `${S} { const mine = ${MINE()}; console.log(mine); } const mine = await c.env.DB.prepare('SELECT id FROM research_answers WHERE id = ?').bind(${A}).first(); if (!mine) ${NO}; ${DEL(A)}`],
  // Row that is always there
  countRow: [false, `${S} const mine = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(${A}, user.id).first(); if (!mine) ${NO}; ${DEL(A)}`],
  allResults: [false, `${S} const mine = await c.env.DB.prepare('SELECT id FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(${A}, user.id).all(); if (!mine.results) ${NO}; ${DEL(A)}`],
  leftJoin: [false, `${S} const row = await c.env.DB.prepare('SELECT a.id FROM research_answers a LEFT JOIN project_members m ON m.project_id = a.project_id AND m.user_id = ? WHERE a.id = ?').bind(user.id, ${A}).first(); if (!row) ${NO}; ${DEL(A)}`],
  // SQL
  orWhere: [false, `${S} ${DEL(`${A}, user.id`, 'DELETE FROM research_answers WHERE id = ? OR owner_user_id = ?')}`],
  notOwner: [false, `${S} ${DEL(`${A}, user.id`, 'DELETE FROM research_answers WHERE id = ? AND NOT (owner_user_id = ?)')}`],
  notOwnerAnd: [false, `${S} ${DEL(`${A}, user.id`, 'DELETE FROM research_answers WHERE id = ? AND NOT (project_id = 1 AND owner_user_id = ?)')}`],
  notExists: [false, `${S} ${DEL(`${A}, user.id`, 'DELETE FROM research_answers WHERE id = ? AND NOT EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = research_answers.project_id AND m.user_id = ?)')}`],
  existsFree: [false, `${S} ${DEL(`${A}, user.id`, 'DELETE FROM research_answers WHERE id = ? AND EXISTS (SELECT 1 FROM project_members m WHERE m.user_id = ?)')}`],
  scalarRole: [false, `${S} ${DEL(`${A}, user.id`, "DELETE FROM research_answers WHERE id = ? AND \\'admin\\' = (SELECT role FROM users WHERE id = ?)")}`],
  caseWhen: [false, `${S} ${DEL(`${A}, user.id`, 'DELETE FROM research_answers WHERE id = ? AND CASE WHEN owner_user_id = ? THEN 1 ELSE 1 END = 1')}`],
  equalsZero: [false, `${S} ${DEL(`${A}, user.id`, 'DELETE FROM research_answers WHERE id = ? AND (owner_user_id = ?) = 0')}`],
  isNotTrue: [false, `${S} ${DEL(`${A}, user.id`, 'DELETE FROM research_answers WHERE id = ? AND (owner_user_id = ?) IS NOT TRUE')}`],
  union: [false, `${S} const row = await c.env.DB.prepare('SELECT id FROM research_answers WHERE owner_user_id = ? AND id = ? UNION SELECT id FROM research_answers WHERE id = ?').bind(user.id, ${A}, ${A}).first(); if (!row) ${NO}; ${DEL(A)}`],
  numbered: [false, `${S} ${DEL(`user.id, ${A}`, 'DELETE FROM research_answers WHERE id = ?2 AND owner_user_id = ?2')}`],
  numberedSwap: [false, `${S} ${DEL(`user.id, ${A}`, 'DELETE FROM research_answers WHERE owner_user_id = ?2 AND id = ?1')}`],
  numberedOk: [true, `${S} ${DEL(`user.id, ${A}`, 'DELETE FROM research_answers WHERE id = ?2 AND owner_user_id = ?1')}`],
  bindOrder: [false, `${S} ${DEL(`user.id, ${A}`, 'DELETE FROM research_answers WHERE id = ? AND owner_user_id = ?')}`],
  batch: [false, `${S} const mine = ${MINE()}; if (!mine) ${NO}; await c.env.DB.batch([c.env.DB.prepare('DELETE FROM research_answers WHERE id = ?').bind(c.req.query('b'))]);`],
  otherTenantSub: [false, `${S} const b = await c.req.json(); ${DEL(`${A}, b.project`, 'DELETE FROM research_answers WHERE id = ? AND project_id IN (SELECT project_id FROM project_members WHERE project_id = ?)')}`],
  // Inserts
  insertBodyParent: [false, `${S} const b = await c.req.json(); await c.env.DB.prepare('INSERT INTO votes (deal_id, user_id) VALUES (?, ?)').bind(b.deal, user.id).run();`],
  insertBodyTenant: [false, `${S} const b = await c.req.json(); await c.env.DB.prepare('INSERT INTO votes (project_id, user_id) VALUES (?, ?)').bind(b.project, user.id).run();`],
  insertTenantId: [false, `${S} const b = await c.req.json(); await c.env.DB.prepare('INSERT INTO votes (workspace_id, user_id) VALUES (?, ?)').bind(b.workspace, user.id).run();`],
  upsert: [false, `${S} const b = await c.req.json(); await c.env.DB.prepare('INSERT INTO research_answers (id, owner_user_id, answer) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET owner_user_id = excluded.owner_user_id, answer = excluded.answer').bind(b.id, user.id, b.answer).run();`],
  replaceInto: [false, `${S} const b = await c.req.json(); await c.env.DB.prepare('INSERT OR REPLACE INTO research_answers (id, owner_user_id, answer) VALUES (?, ?, ?)').bind(b.id, user.id, b.answer).run();`],
  upsertReturning: [false, `${S} const b = await c.req.json(); const row = await c.env.DB.prepare('INSERT INTO research_answers (id, answer) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET answer = answer RETURNING id').bind(b.id, 'x').first(); await c.env.DB.prepare('DELETE FROM votes WHERE answer_id = ?').bind(row.id).run();`],
  // Who asks
  guardedLoader: [false, `const member = await loadMember(c, c.req.query('user')); ${DEL(`${A}, member.id`, 'DELETE FROM research_answers WHERE id = ? AND owner_user_id = ?')}`],
  targetOfPair: [false, `const { user, target } = await both(c); console.log(user.id); ${DEL(`${A}, target.id`, 'DELETE FROM research_answers WHERE id = ? AND owner_user_id = ?')}`],
  contextHeader: [false, `${S} c.set('actor', { id: c.req.header('x-actor') }); const actor = c.get('actor'); ${DEL(`${A}, actor.id`, 'DELETE FROM research_answers WHERE id = ? AND owner_user_id = ?')}`],
  namedMember: [false, `${S} const member = await findMember(c.env, c.req.query('user')); const row = await c.env.DB.prepare('SELECT id, owner_user_id FROM research_answers WHERE id = ?').bind(${A}).first(); if (row.owner_user_id !== member.id) return c.json({ code: 'forbidden' }, 403); ${DEL('row.id')}`],
  tokenColumn: [false, `${S} const b = await c.req.json(); ${DEL('b.page', 'DELETE FROM feeds WHERE page_token = ?')}`],
  roleOnly: [false, `${S} if (user.role !== 'admin') return c.json({ code: 'admin_required' }, 403); ${DEL(A)}`],
  uiOnly: [false, `${S} ${DEL(A)}`],
  // One helper, two calls
  twoLoads: [false, `${S} const a = await loadRow(c.env, ${A}); const b = await loadRow(c.env, c.req.query('b')); if (a.owner_user_id !== user.id) return c.json({ code: 'forbidden' }, 403); ${DEL('b.id')}`],
  twoChecks: [false, `${S} ${GUARD} const other = c.req.query('b'); const canEdit = await canReadProject(c.env, other, user); await c.env.DB.prepare('DELETE FROM research_answers WHERE project_id = ?').bind(other).run(); return c.json({ canEdit });`],
  extraArg: [false, `${S} const row = await loadRow(c.env, ${A}); if (!(await canReadLogged(c.env, ${P}, user, row))) return c.json({ code: 'project_not_found' }, 404); ${DEL('row.id')}`],
  // Names
  genericLink: [false, `${S} const mine = await c.env.DB.prepare('SELECT 1 AS x FROM votes WHERE target_id = ? AND user_id = ?').bind(c.req.query('t'), user.id).first(); if (!mine) ${NO}; ${DEL("c.req.query('t')", 'DELETE FROM feeds WHERE target_id = ?')}`],
  twoParents: [false, `${S} const mine = await c.env.DB.prepare('SELECT id FROM approval_steps WHERE id = ? AND owner_user_id = ?').bind(${A}, user.id).first(); if (!mine) ${NO}; ${DEL(A, 'DELETE FROM step_notes WHERE step_id = ?')}`],
  companyProject: [false, `${S} ${GUARD} ${DEL(P, 'DELETE FROM companies WHERE id = ?')}`],
  siblingAnalysis: [false, `${S} const mine = await c.env.DB.prepare('SELECT id FROM market_analyses WHERE id = ? AND owner_user_id = ?').bind(${A}, user.id).first(); if (!mine) ${NO}; ${DEL(A, 'DELETE FROM market_risk WHERE analysis_id = ?')}`],
  // More of the same
  bookmark: [false, `${S} const seen = await c.env.DB.prepare('SELECT id FROM votes WHERE answer_id = ? AND user_id = ?').bind(${A}, user.id).first(); if (!seen) ${NO}; ${DEL(A)}`],
  bookmarkSub: [false, `${S} ${DEL(`${A}, user.id`, 'DELETE FROM research_answers WHERE id = ? AND id IN (SELECT answer_id FROM votes WHERE user_id = ?)')}`],
  inverted404: [false, `${S} const mine = ${MINE()}; if (mine) return c.json({ code: 'x_y' }, 404); ${DEL(A)}`],
  inverted409: [false, `${S} const mine = ${MINE()}; if (mine) return c.json({ code: 'x_y' }, 409); ${DEL(A)}`],
  invertedAccess: [false, `${S} if (await canReadProject(c.env, ${P}, user)) return c.json({ code: 'member_already' }, 403); ${DEL(P, 'DELETE FROM research_answers WHERE project_id = ?')}`],
  afterWriteMark: [false, `${S} const row = await c.env.DB.prepare('SELECT id, owner_user_id FROM research_answers WHERE id = ?').bind(${A}).first(); ${DEL(A)} if (!row || row.owner_user_id !== user.id) return c.json({ code: 'forbidden' }, 403);`],
  optionalMark: [false, `${S} const row = await c.env.DB.prepare('SELECT id, owner_user_id FROM research_answers WHERE id = ?').bind(${A}).first(); if (c.req.query('strict')) { if (row.owner_user_id !== user.id) return c.json({ code: 'forbidden' }, 403); } ${DEL('row.id')}`],
  boolFlag: [false, `${S} const row = await c.env.DB.prepare('SELECT id, owner_user_id FROM research_answers WHERE id = ?').bind(${A}).first(); const isMine = row.owner_user_id === user.id; if (isMine) return c.json({ code: 'own_answer' }, 403); ${DEL('row.id')}`],
  boolFlagOk: [true, `${S} const row = await c.env.DB.prepare('SELECT id, owner_user_id FROM research_answers WHERE id = ?').bind(${A}).first(); const isMine = row.owner_user_id === user.id; if (!isMine) return c.json({ code: 'forbidden' }, 403); ${DEL('row.id')}`],
  noAwaitThrow: [false, `${S} mustOwn(c.env, ${A}, user.id); ${DEL(A)}`],
  otherBranch: [false, `${S} const b = await c.req.json(); if (b.kind === 'one') { const mine = ${MINE()}; if (!mine) ${NO}; return c.json({ ok: true }); } ${DEL(A)}`],
  switchCase: [false, `${S} const b = await c.req.json(); switch (b.kind) { case 'one': { const mine = ${MINE()}; if (!mine) ${NO}; break; } default: break; } ${DEL(A)}`],
  helperCondCalled: [false, `${S} const b = await c.req.json(); if (b.strict) await mustOwn(c.env, ${A}, user.id); ${DEL(A)}`],
  lateHelper: [false, `${S} ${DEL(A)} await mustOwn(c.env, ${A}, user.id);`],
  existsRow: [false, `${S} const mine = await c.env.DB.prepare('SELECT EXISTS (SELECT 1 FROM research_answers WHERE id = ? AND owner_user_id = ?) AS yes').bind(${A}, user.id).first(); if (!mine) ${NO}; ${DEL(A)}`],
  doNothing: [true, `${S} const b = await c.req.json(); await c.env.DB.prepare('INSERT INTO research_answers (id, owner_user_id, answer) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING').bind(b.id, user.id, b.answer).run();`],
  upsertWhere: [true, `${S} const b = await c.req.json(); await c.env.DB.prepare('INSERT INTO research_answers (id, owner_user_id, answer) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET answer = excluded.answer WHERE research_answers.owner_user_id = excluded.owner_user_id').bind(b.id, user.id, b.answer).run();`],
  middleWare: [false, `${S} const list = await Promise.all([${A}].map((id) => c.env.DB.prepare('SELECT id FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(id, user.id).first())); if (!list) ${NO}; ${DEL(A)}`],
  okFalse200: [false, `${S} const mine = ${MINE()}; const note = !mine ? { ok: false, code: 'not_mine' } : { ok: true }; console.log(note); ${DEL(A)}`],
  actorColumn: [false, `${S} if (user.role !== 'admin') return c.json({ code: 'admin_required' }, 403); const b = await c.req.json(); await c.env.DB.prepare('INSERT INTO plans (plan_key, amount, updated_by_user_id) VALUES (?, ?, ?) ON CONFLICT(plan_key) DO UPDATE SET amount = excluded.amount').bind(b.key, b.amount, user.id).run();`],
  actorPlain: [false, `${S} const b = await c.req.json(); await c.env.DB.prepare('INSERT INTO plans (deal_id, actor_user_id) VALUES (?, ?)').bind(b.deal, user.id).run();`],
  // How a helper says no, and what its caller does with that
  answerOk: [true, `${S} const r = await loadOwn(c.env, ${A}, user.id); if (!r.ok) ${NO}; ${DEL(A)}`],
  answerOkNull: [false, `${S} const r = await loadOwn(c.env, ${A}, user.id); if (!r) ${NO}; ${DEL(A)}`],
  answerNull: [true, `${S} const r = await nullOwn(c.env, ${A}, user.id); if (!r) ${NO}; ${DEL(A)}`],
  answerWord: [true, `${S} const why = await whyNot(c.env, ${A}, user.id); if (why) return c.json({ code: 'answer_not_found' }, 404); ${DEL(A)}`],
  answerWordNot: [false, `${S} const why = await whyNot(c.env, ${A}, user.id); if (!why) return c.json({ code: 'answer_not_found' }, 404); ${DEL(A)}`],
  countZero: [true, `${S} const mine = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(${A}, user.id).first(); if (Number(mine?.n ?? 0) === 0) ${NO}; ${DEL(A)}`],
  countMany: [false, `${S} const mine = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(${A}, user.id).first(); if (mine.n > 0) ${NO}; ${DEL(A)}`],
  listEmpty: [true, `${S} const { results } = await c.env.DB.prepare('SELECT id FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(${A}, user.id).all(); if (!results.length) ${NO}; ${DEL(A)}`],
  eitherRight: [false, `${S} if (!(await canReadProject(c.env, ${P}, user)) && !(await canReadProject(c.env, c.req.query('b'), user))) return c.json({ code: 'project_not_found' }, 404); ${DEL("c.req.query('b')", 'DELETE FROM research_answers WHERE project_id = ?')}`],
  orAdmin: [true, `${S} const row = await loadRow(c.env, ${A}); const may = user.role === 'admin' || row?.owner_user_id === user.id; if (!may) return c.json({ code: 'forbidden' }, 403); ${DEL('row.id')}`],
  bothLoads: [true, `${S} const a = await loadRow(c.env, ${A}); const b = await loadRow(c.env, c.req.query('b')); if (a.owner_user_id !== user.id || b.owner_user_id !== user.id) return c.json({ code: 'forbidden' }, 403); ${DEL('b.id')}`],
  bothOwn: [false, `${S} const b = await c.req.json(); await mustOwn(c.env, ${A}, user.id); if (b.other) await mustOwn(c.env, b.other, user.id); ${DEL('b.other')}`],
  upsertOwnKey: [true, `${S} const b = await c.req.json(); await c.env.DB.prepare('INSERT INTO research_answers (project_id, owner_user_id, answer) VALUES (?, ?, ?) ON CONFLICT(owner_user_id) DO UPDATE SET answer = excluded.answer').bind(null, user.id, b.answer).run();`],
  upsertWhereOr: [false, `${S} const b = await c.req.json(); await c.env.DB.prepare('INSERT INTO research_answers (id, owner_user_id, answer) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET answer = excluded.answer WHERE research_answers.owner_user_id = excluded.owner_user_id OR answer IS NULL').bind(b.id, user.id, b.answer).run();`],
  rowNoAwait: [false, `${S} const mine = ${MINE().replace('await ', '')}; if (!mine) ${NO}; ${DEL(A)}`],
  forceOr: [false, `${S} const b = await c.req.json(); const mine = ${MINE()}; if (!(b.force || mine)) return c.json({ code: 'already_gone' }, 409); ${DEL(A)}`],
  // Known limits: a list may be empty, and what another module returns is not followed
  loopEmpty: [false, `${S} const b = await c.req.json(); for (const one of b.list) { const mine = ${MINE()}; if (!mine) ${NO}; console.log(one); } ${DEL(A)}`],
  memberElsewhere: [false, `const member = await loadFar(c, c.req.query('user')); ${DEL(`${A}, member.id`, 'DELETE FROM research_answers WHERE id = ? AND owner_user_id = ?')}`],
  sameBranch: [false, `${S} const b = await c.req.json(); if (b.kind === 'one') { const mine = ${MINE()}; if (!mine) ${NO}; ${DEL(A)} }`],
  // A status that says nothing about rights is weighed in the same way.
  lateState: [false, `${S} ${DEL(A)} const mine = ${MINE()}; if (!mine) return c.json({ code: 'already_gone' }, 409);`],
  thrownState: [false, `${S} const mine = ${MINE()}; try { if (!mine) throw new HTTPException(409, { message: 'gone' }); } catch (e) { console.log(e); } ${DEL(A)}`],
  thrownPlain: [false, `${S} const mine = ${MINE()}; try { if (!mine) throw new Error('nothing here'); } catch (e) { console.log(e); } ${DEL(A)}`],
  memberOfCompany: [true, `${S} ${GUARD} ${DEL(P, 'DELETE FROM company_notes WHERE company_id = ?')}`],
  // Not everybody who lacks the row is refused
  butBanned: [false, `${S} const mine = ${MINE()}; if (!mine && !user.banned) ${NO}; ${DEL(A)}`],
  butFree: [false, `${S} const mine = ${MINE()}; if (!mine && user.plan !== 'free') ${NO}; ${DEL(A)}`],
  butMember: [false, `${S} const mine = ${MINE()}; if (!mine && user.role !== 'member') ${NO}; ${DEL(A)}`],
  butListed: [false, `${S} const mine = ${MINE()}; if (!mine && !['admin', 'member'].includes(user.role)) ${NO}; ${DEL(A)}`],
  butGuest: [false, `${S} const mine = ${MINE()}; if (!mine && !isGuest(user)) ${NO}; ${DEL(A)}`],
  butQuota: [false, `${S} const mine = ${MINE()}; if (!mine && !hasQuota(user)) ${NO}; ${DEL(A)}`],
  butBlocked: [false, `${S} const row = await loadRow(c.env, ${A}); if (row.owner_user_id !== user.id && !isBlocked(user, row)) return c.json({ code: 'forbidden' }, 403); ${DEL('row.id')}`],
  butActive: [false, `${S} const row = await loadRow(c.env, ${A}); if (row.owner_user_id !== user.id && !isActive(user, row)) return c.json({ code: 'forbidden' }, 403); ${DEL('row.id')}`],
  butNotAdmin: [false, `${S} const mine = ${MINE()}; if (!mine && !isNotAdmin(user)) ${NO}; ${DEL(A)}`],
  butSet: [true, `${S} const mine = ${MINE()}; const role = user.role; if (!mine && !ADMIN_ROLES.includes(role)) ${NO}; ${DEL(A)}`],
  butEditor: [true, `${S} const row = await loadRow(c.env, ${A}); if (row.owner_user_id !== user.id && !canEdit(user, row)) return c.json({ code: 'forbidden' }, 403); ${DEL('row.id')}`],
  butFreeMark: [false, `${S} const row = await loadRow(c.env, ${A}); if (row.owner_user_id !== user.id && user.plan !== 'free') return c.json({ code: 'forbidden' }, 403); ${DEL('row.id')}`],
  butAdmin: [true, `${S} const mine = ${MINE()}; if (!mine && user.role !== 'admin') ${NO}; ${DEL(A)}`],
  butAdmins: [true, `${S} const mine = ${MINE()}; if (!mine && !['admin', 'staff'].includes(String(user.role).toLowerCase())) ${NO}; ${DEL(A)}`],
  butIsAdmin: [true, `${S} const mine = ${MINE()}; if (!mine && !user.is_admin && !isStaff(user)) ${NO}; ${DEL(A)}`],
  defaultCase: [false, `${S} const b = await c.req.json(); const mine = ${MINE()}; switch (b.kind) { case 'one': break; default: if (!mine) ${NO}; } ${DEL(A)}`],
  // A refusal that a promise swallows, and a write that runs whatever was refused
  allSettled: [false, `${S} await Promise.allSettled([mustOwn(c.env, ${A}, user.id)]); ${DEL(A)}`],
  promiseAny: [false, `${S} await Promise.any([mustOwn(c.env, ${A}, user.id), Promise.resolve()]); ${DEL(A)}`],
  promiseRace: [false, `${S} await Promise.race([mustOwn(c.env, ${A}, user.id), Promise.resolve()]); ${DEL(A)}`],
  thenSecond: [false, `${S} await mustOwn(c.env, ${A}, user.id).then(() => 1, () => 0); ${DEL(A)}`],
  keptSettled: [false, `${S} const own = mustOwn(c.env, ${A}, user.id); await Promise.allSettled([own]); ${DEL(A)}`],
  keptCaught: [false, `${S} const own = mustOwn(c.env, ${A}, user.id); await own.catch(() => null); ${DEL(A)}`],
  keptAwaited: [true, `${S} const own = mustOwn(c.env, ${A}, user.id); await own; ${DEL(A)}`],
  allHelper: [true, `${S} await Promise.all([mustOwn(c.env, ${A}, user.id)]); ${DEL(A)}`],
  finallyHelper: [false, `${S} try { await mustOwn(c.env, ${A}, user.id); } finally { ${DEL(A)} }`],
  finallyInline: [false, `${S} try { const mine = ${MINE()}; if (!mine) ${NO}; } finally { ${DEL(A)} }`],
  finallyCalled: [false, `${S} try { await mustOwn(c.env, ${A}, user.id); } finally { await drop(c.env, ${A}); }`],
  finallyThen: [false, `${S} await mustOwn(c.env, ${A}, user.id).finally(async () => { ${DEL(A)} });`],
  catchWrite: [false, `${S} try { await mustOwn(c.env, ${A}, user.id); } catch { ${DEL(A)} return c.json({ code: 'gone' }, 404); }`],
  keptLate: [false, `${S} const own = mustOwn(c.env, ${A}, user.id); ${DEL(A)} await own;`],
  finallyAfter: [true, `${S} try { await mustOwn(c.env, ${A}, user.id); } finally { console.log('done'); } ${DEL(A)}`],
  finallyBefore: [true, `${S} await mustOwn(c.env, ${A}, user.id); try { console.log('go'); } finally { ${DEL(A)} }`],
  finallyOwn: [true, `${S} try { await mustOwn(c.env, ${A}, user.id); } finally { ${DEL(`${A}, user.id`, 'DELETE FROM research_answers WHERE id = ? AND owner_user_id = ?')} }`],
  // An answer that is taken from a list by its position, and a parameter under another name
  allPlace: [true, `${S} const [ok, x] = await Promise.all([canReadProject(c.env, ${P}, user), findMember(c.env, user.id)]); if (!ok) return c.json({ code: 'project_not_found' }, 404); console.log(x); ${DEL(P, 'DELETE FROM research_answers WHERE project_id = ?')}`],
  allPlaceOwn: [true, `${S} const [x, ok] = await Promise.all([findMember(c.env, user.id), isOwn(c.env, ${A}, user.id)]); if (!ok) ${NO}; console.log(x); ${DEL(A)}`],
  allPlaceOther: [false, `${S} const [x, ok] = await Promise.all([findMember(c.env, user.id), isOwn(c.env, ${A}, user.id)]); if (!x) ${NO}; console.log(ok); ${DEL(A)}`],
  uidParam: [true, `${S} const ok = await ownBy(c.env, ${A}, user.id); if (!ok) ${NO}; ${DEL(A)}`],
  uidParamOther: [false, `${S} const ok = await ownBy(c.env, ${A}, c.req.query('u')); if (!ok) ${NO}; ${DEL(A)}`],
};
const HELPERS = `
function isGuest(user) { return user.kind === 'guest'; }
function hasQuota(user) { return user.quota > 0; }
function isBlocked(user, row) { return row.blocked === user.kind; }
const ADMIN_ROLES = ['admin', 'staff'];
function isActive(user, row) { return row.state !== user.kind; }
function isNotAdmin(user) { return user.role !== 'admin'; }
function canEdit(user, row) { return row.editor_user_id === user.id; }
function isStaff(user) { return user.role === 'staff'; }
async function isOwn(env, id, userId) { const row = await env.DB.prepare('SELECT id FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(id, userId).first(); return !!row; }
async function ownBy(env, id, uid) { const row = await env.DB.prepare('SELECT owner_user_id FROM research_answers WHERE id = ?').bind(id).first(); if (!row) return false; return row.owner_user_id === uid; }
async function drop(env, id) { await env.DB.prepare('DELETE FROM research_answers WHERE id = ?').bind(id).run(); }
async function mustOwn(env, id, userId) { const row = await env.DB.prepare('SELECT id FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(id, userId).first(); if (!row) throw new Error('Unauthorized'); return row; }
async function loadOwn(env, id, userId) { const row = await env.DB.prepare('SELECT id FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(id, userId).first(); if (!row) return { ok: false, code: 'answer_not_found' }; return { ok: true, row }; }
async function nullOwn(env, id, userId) { const row = await env.DB.prepare('SELECT id FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(id, userId).first(); if (!row) return null; return row; }
async function loadRow(env, id) { return env.DB.prepare('SELECT id, owner_user_id FROM research_answers WHERE id = ?').bind(id).first(); }
async function whyNot(env, id, userId) { const row = await env.DB.prepare('SELECT id FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(id, userId).first(); if (!row) return 'not_yours'; return null; }
async function findMember(env, id) { return env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(id).first(); }
async function canReadLogged(env, projectId, user, row) { console.log(row); const hit = await env.DB.prepare('SELECT 1 AS yes FROM project_members WHERE project_id = ? AND user_id = ?').bind(projectId, user.id).first(); return hit !== null; }
async function loadMember(c, id) { const token = c.req.header('x-session'); if (!token) throw new HTTPException(401, { message: 'x' }); return c.env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(id).first(); }
async function loadFar(c, id) { const token = c.req.header('x-session'); if (!token) throw new HTTPException(401, { message: 'x' }); return directory.find(id); }
async function both(c) { const token = c.req.header('x-session'); if (!token) throw new HTTPException(401, { message: 'x' }); const user = await c.env.DB.prepare('SELECT user_id AS id FROM user_sessions WHERE token = ?').bind(token).first(); const target = await c.env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(c.req.query('user')).first(); return { user, target }; }
`;
const SQL = `CREATE TABLE votes (id INTEGER PRIMARY KEY, project_id INTEGER, workspace_id INTEGER, deal_id INTEGER, answer_id INTEGER, target_id INTEGER, user_id INTEGER);
CREATE TABLE plans (id INTEGER PRIMARY KEY, deal_id INTEGER, plan_key TEXT UNIQUE, amount INTEGER, updated_by_user_id INTEGER, actor_user_id INTEGER);
CREATE TABLE feeds (id INTEGER PRIMARY KEY, target_id INTEGER, page_token TEXT, owner_user_id INTEGER);
CREATE TABLE approval_steps (id INTEGER PRIMARY KEY, owner_user_id INTEGER);
CREATE TABLE formation_steps (id INTEGER PRIMARY KEY, owner_user_id INTEGER);
CREATE TABLE step_notes (id INTEGER PRIMARY KEY, step_id INTEGER REFERENCES formation_steps(id), approval_step_id INTEGER REFERENCES approval_steps(id));
CREATE TABLE companies (id INTEGER PRIMARY KEY, owner_user_id INTEGER);
CREATE TABLE company_notes (id INTEGER PRIMARY KEY, company_id INTEGER);
CREATE TABLE market_analyses (id INTEGER PRIMARY KEY, owner_user_id INTEGER);
CREATE TABLE market_risk (id INTEGER PRIMARY KEY, analysis_id INTEGER REFERENCES research_answers(id));
`;
/** The source shows that nothing ties the row to who asks. */
const SURE = [
  'destructDefault', 'computedNames', 'loopIds', 'promiseAll', 'helperIgnoredNull', 'leftJoin', 'orWhere', 'notOwner', 'notOwnerAnd',
  'notExists', 'existsFree', 'union', 'numbered', 'batch', 'otherTenantSub', 'insertBodyTenant', 'guardedLoader', 'targetOfPair', 'contextHeader',
  'tokenColumn', 'roleOnly', 'uiOnly', 'twoLoads', 'twoParents', 'siblingAnalysis', 'inverted409', 'existsRow', 'okFalse200', 'actorPlain',
];
const tree: Tree = { ...TREE, 'cloudflare-worker/sql/migrations/050_more.sql': SQL, [R]: TREE[R]!.replace('export default research;', HELPERS + Object.entries(CASES).map(([name, [, body]]) => `research.post('/:project/answers/:answer/${name}', async (c) => {\n${body.replaceAll('; ', ';\n')}\n  return c.json({ ok: true });\n});`).join('\n') + '\nexport default research;') };
const { graph } = await bench.build(tree, { conventions });
const options = { graph, source: blobsOf(tree) };
const of = async (name: string): Promise<RowTie> => (await rowTies(await traceWorkflow({ method: 'POST', path: `/api/research/10/answers/1/${name}` }, options), options)).rows.at(-1)!;
/** Near misses that are still called held, each with its reason in docs/workflows/VALUES.md. One that gets better has to leave this list. */
const LIMITS = ['bookmarkSub', 'loopEmpty', 'memberElsewhere', 'keptLate'];

test('held with complete evidence is said only where the source shows it', async () => {
  const got: string[] = [], missed: string[] = [], sure: string[] = [];
  for (const [name, [held]] of Object.entries(CASES)) {
    const row = await of(name);
    if (process.env['SHOW']) console.log(held ? 'yes' : 'no ', name.padEnd(22), row.verdict, row.evidence, row.values.map((one) => `${one.column}:${one.standing}`).join(' '), '|', [...row.open].join('; '));
    if (held && (row.verdict !== 'held' || row.evidence !== 'complete')) missed.push(name);
    if (!held && row.verdict === 'held' && row.evidence === 'complete') got.push(name);
    if (!held && ['no-check', 'other-value', 'role-only'].includes(row.verdict) && row.evidence === 'complete') sure.push(name);
    if (row.evidence === 'incomplete') assert.ok(row.open.length > 0, name);
  }
  assert.equal(Object.keys(CASES).length, 150);
  assert.deepEqual([missed, got], [[], LIMITS]);
  assert.deepEqual(sure, SURE);
});
