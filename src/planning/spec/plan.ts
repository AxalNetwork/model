/** Builds one plan from a request, repository facts and a backlog snapshot. Pure: equal input gives an equal digest. */
import { AxalError, digestOf, isUtc, parseUtc } from '#shared';
import { compare, type SourceRef } from '../../mirror/index.ts';
import { CANDIDATE_LIMIT, holders, search, SHOWN_LIMIT, words } from './backlog.ts';
import { type ExternalDependency, PLAN_SCHEMA, type AcceptanceCriterion, type AffectedPath, type Blocker, type Capability, type FieldChange, type Gap, type Plan, type PlanInput, type Proposal, type RelatedItem, type RequiredTest, type Requirement, type Specification, type Step } from './contract.ts';
import { missingConventions } from './conventions.ts';
import { cycleThrough, orderSteps } from './dag.ts';
import { intake, type Intake } from './intake.ts';
import { bodyDigest, marker, renderBody } from './render.ts';

export const PLANNER_VERSION = 'plan/5';
export const DEFAULT_MAX_AGE_MS = 60 * 60_000;
const MIGRATIONS = 'cloudflare-worker/sql/migrations/';
const SHOWN = 50;
const LIVE = new Set(['production', 'staged', 'preview']);
const SCHEMA_CHANGE = /\b(?:add|new|create|rename|drop|remove|change|alter|make)\b.{0,80}\b(?:columns?|tables?|index(?:es)?|foreign keys?|schema|nullable)\b/i;
const DESTRUCTIVE = /\b(?:drop|remove|delete|rename)\b.{0,60}\b(?:columns?|tables?)\b|\bnot null\b/i;
const STORES = /\b(?:stores?|saves?|records?|remembers?|persists?|history of|keeps? (?:a|the|each|every))\b/i;
const SCREEN = /\b(?:screen|page|button|modal|dialog|tab|panel|menu|banner|view|table row|column header|form)\b/i;
const OTHERS_DATA = /\b(?:other|another|every|all|any) (?:users?|members?|persons?|people|founders?|investors?|sponsors?|projects?|admins?|teams?)\b|\badmins?\b|\bon behalf of\b|\bimpersonat/i;
const MONEY = /\b(?:pay(?:ment|out|s)?|invoice|refund|billing|money|wallet|transfer|stripe|mercury|price|pricing|capital call)\b/i;
const IDENTITY = /\b(?:auth(?:entication|orization)?|sign[- ]?in|log[- ]?in|password|session|token|permission|role|secret|passkey)s?\b/i;
const WHO: Readonly<Record<string, string>> = { anonymous: 'a caller with no session', 'signed-in': 'a signed-in caller with nothing more', 'wrong-role': 'a caller with the wrong role', 'other-project': 'a caller from another project', 'other-person': 'a caller who is not the person of the record', 'no-sponsor': 'a caller with no sponsor', 'support-session': 'a support session' };

const stripRange = (range: string): string => range.replace(/^[\^~=v\s]+/, '');
const merge = (gaps: Gap[]): Gap[] => { const out = new Map<string, Gap>(); for (const gap of gaps) { const known = out.get(gap.reason); if (!known || gap.count > known.count) out.set(gap.reason, gap); } return [...out.values()].sort((a, b) => b.count - a.count || compare(a.reason, b.reason)); };
const quote = (list: readonly (string | number)[], max = 5): string => `${list.slice(0, max).join(', ')}${list.length > max ? ` and ${list.length - max} more` : ''}`;

/** Equal for the same request at any commit: it uses the names as written, before any rename is followed. */
export function idempotencyKey(repository: string, read: Pick<Intake, 'kind' | 'subjects' | 'title'>): string {
  return digestOf({ v: 1, repository, kind: read.kind, subjects: read.subjects.map((subject) => `${subject.kind} ${subject.name}`).sort(compare), title: words(read.title).sort(compare) });
}

interface Scope { capabilities: Capability[]; affected: AffectedPath[]; unknowns: string[]; obsolete: { path: string; reason: string }[]; blockers: Blocker[]; tables: string[]; noop: string | null; /** Refusals that a changed route gives now. */ kept: { route: string; who: string; status: number; code: string | null; certain: boolean }[] }

function resolveSubjects({ facts, conventions }: PlanInput, read: Intake): Scope {
  const out: Scope = { capabilities: [], affected: [], unknowns: [], obsolete: [], blockers: [], tables: [], noop: null, kept: [] };
  const paths = new Map<string, AffectedPath>();
  const order = { write: 0, create: 1, read: 2, candidate: 3 } as const;
  const touch = (path: string, role: AffectedPath['role'], basis: string, ref: SourceRef | null = null): void => {
    const file = facts.file(path);
    const generated = conventions.generatedNotCommitted?.value.some((name) => path === name || path.endsWith(`/${name}`)) || file?.status === 'generated';
    // Named or not, these are never edited by a task.
    const lock = /(?:^|\/)package-lock\.json$/.test(path);
    let why: string | null = null;
    if (role === 'write' || role === 'create') {
      if (path.startsWith(MIGRATIONS) && file && conventions.appliedMigrationsFrozen) why = 'an applied migration is never edited; a new one follows it';
      else if (path === 'CHANGELOG.md' && conventions.changelogReserved) why = 'only Session 1 edits it';
      else if ((generated && !lock) || path.startsWith('docs/')) why = 'it is generated and not edited by hand';
      else if (file?.status === 'archived') why = 'it is archived';
    }
    if (why) { role = 'read'; basis = `${basis}; ${why}`; }
    const known = paths.get(path);
    if (!known || order[role] < order[known.role]) paths.set(path, { path, role, basis, status: file?.status ?? null, ref: ref ?? file?.ref ?? null });
  };
  const change = read.kind === 'unknown' ? 'read' : 'write';
  const adding = (name: string): boolean => read.text.split('\n').some((line) => { const at = line.indexOf(name); return at >= 0 && /\b(?:add|create|new|introduce)\b[^.]{0,60}$/i.test(line.slice(0, at)); });
  const gone: string[] = [];
  let present = 0;
  for (const subject of read.subjects) {
    const item: Capability = { subject, state: 'not-seen', detail: '', refs: [], gaps: [] };
    if (subject.kind === 'path') {
      const alike = facts.file(subject.name) || subject.name.includes('/') ? [] : facts.named(subject.name);
      const file = facts.file(alike.length === 1 ? alike[0]! : subject.name);
      const moved = file ? null : facts.movedTo(subject.name);
      if (alike.length > 1) {
        item.state = 'exists'; item.detail = `${alike.length} files have this name`; item.refs = alike.slice(0, 10).map((path) => facts.file(path)!.ref);
        out.unknowns.push(`${alike.length} files are named ${subject.name}. The request does not say which one it means.`);
        for (const path of alike.slice(0, 10)) touch(path, 'candidate', `has the name ${subject.name}`);
      } else if (file) {
        item.state = LIVE.has(file.status) ? 'exists' : 'exists-not-shipped';
        item.detail = `file with status ${file.status}`;
        item.refs = [file.ref];
        if (file.status === 'archived') out.obsolete.push({ path: file.path, reason: 'an archived document; it is not evidence of how the product works now' });
        if (file.status === 'disabled') out.unknowns.push(`${file.path} belongs to a service that its repository declares inactive. A person must confirm that it should change.`);
        touch(file.path, file.status === 'archived' ? 'read' : change, 'named by the request');
      } else if (moved) {
        item.state = 'moved'; item.detail = `now ${moved}`; item.refs = [facts.file(moved)!.ref];
        touch(moved, change, `named by the request as ${subject.name}, since renamed`);
      } else if (read.kind === 'feature' && adding(subject.name)) { item.state = 'absent'; item.detail = 'a new file'; touch(subject.name, 'create', 'named by the request as new'); } else {
        item.state = 'gone'; item.detail = 'not in the tree at this commit, and no recorded rename leads to it';
        if (/\.md$/.test(subject.name)) out.obsolete.push({ path: subject.name, reason: 'not in the tree at this commit' });
      }
    } else if (subject.kind === 'route') {
      const [method, path] = subject.name.includes(' ') ? subject.name.split(' ') as [string, string] : [null, subject.name];
      const found = facts.route(method, path);
      item.gaps = found.gaps;
      const live = found.hits.filter((hit) => LIVE.has(hit.status));
      if (found.hits.length) {
        item.state = live.length ? 'exists' : 'exists-not-shipped';
        item.detail = live.length ? `${live.length} production route${live.length > 1 ? 's' : ''}` : 'only in code that does not ship';
        item.refs = found.hits.flatMap((hit) => [hit.ref, ...hit.handlers]).slice(0, 10);
        for (const hit of live.length ? live : found.hits) {
          touch(hit.ref.path, live.length ? change : 'read', `declares ${hit.method} ${path}`, hit.ref);
          for (const caller of hit.callers) touch(caller.path, 'read', `calls ${hit.method} ${path}`, caller);
          if (live.length) {
            const guards = facts.guards?.(hit.method, path);
            if (guards?.established) item.refs.push(...guards.guards.map((guard) => guard.ref));
            if (guards?.established) out.kept.push(...(guards.refusals ?? []).map((refusal) => ({ route: `${hit.method} ${path}`, ...refusal })));
            if (guards?.built === false) { item.state = 'partial'; item.detail = 'declared, and answers 501 to everybody: planned and not built'; }
            if (!guards?.established) out.unknowns.push(`Who may call ${hit.method} ${path} was not established. A person must read its guards.`);
            for (const gap of guards?.gaps ?? []) out.unknowns.push(`${hit.method} ${path}: ${gap}.`);
          }
        }
        if (method && live.length && item.state === 'exists' && read.kind === 'feature' && adding(subject.name)) out.blockers.push({ code: 'already-exists', detail: `the request adds ${subject.name}, which is already served`, item: null });
      } else {
        item.state = found.otherMethods ? 'partial' : found.gaps.length || found.truncated ? 'not-seen' : 'absent';
        item.detail = found.otherMethods ? 'the path answers other methods' : 'no route at this commit answers it';
        if (read.kind === 'feature') {
          const name = /^\/api\/([\w-]+)/.exec(path)?.[1]?.replaceAll('-', '_');
          const near = facts.near?.(path) ?? [];
          // One file serves everything beside the new route, so the route belongs there. With several, a person has to say.
          if (near.length === 1) touch(near[0]!.path, 'write', `serves the ${near[0]!.routes} routes nearest to it, under ${near[0]!.prefix}`, near[0]!.ref);
          else if (near.length) { for (const file of near.slice(0, 5)) touch(file.path, 'candidate', `serves ${file.routes} routes under ${file.prefix}`, file.ref); out.unknowns.push(`${near.length} files serve routes under ${near[0]!.prefix}. The request does not say which one takes ${subject.name}.`); }
          else if (name) { const file = `cloudflare-worker/src/routes/${name}.ts`; touch(file, facts.file(file) ? 'write' : 'create', `where a router for ${path} is kept`); }
        }
      }
    } else if (subject.kind === 'table' || (/^[a-z][a-z0-9_]+$/.test(subject.name) && subject.kind === 'symbol' && facts.table(subject.name).found)) {
      const { found, gaps } = facts.table(subject.name);
      item.gaps = gaps;
      if (found) {
        item.state = 'exists';
        item.detail = `${found.schema.length} schema statements, ${found.uses.length} uses in code`;
        item.refs = [...found.schema.map((entry) => entry.ref), ...found.uses.map((entry) => entry.ref)].slice(0, 10);
        out.tables.push(subject.name);
        for (const entry of found.schema) touch(entry.ref.path, 'read', `${entry.change} ${subject.name}`, entry.ref);
        for (const entry of found.uses) touch(entry.ref.path, 'read', `${entry.mode} ${subject.name}`, entry.ref);
      } else {
        item.state = gaps.length ? 'not-seen' : read.kind === 'feature' ? 'absent' : 'gone';
        item.detail = 'no schema or code names this table';
        out.tables.push(subject.name);
      }
    } else if (subject.kind === 'symbol') {
      const found = facts.symbol(subject.name);
      item.gaps = found.gaps;
      if (found.hits.length) {
        item.state = 'exists'; item.detail = quote(found.hits.map((hit) => hit.label)); item.refs = found.hits.map((hit) => hit.ref);
        const files = new Set(found.hits.map((hit) => hit.ref.path));
        for (const hit of found.hits) touch(hit.ref.path, files.size === 1 ? change : 'candidate', `defines ${subject.name}`, hit.ref);
        if (files.size > 1) out.unknowns.push(`${subject.name} is defined in ${files.size} files. The request does not say which one it means.`);
      } else { item.state = found.gaps.length ? 'not-seen' : read.kind === 'feature' ? 'absent' : 'gone'; item.detail = 'no definition in code that ships'; }
    } else if (subject.kind === 'package') {
      const found = facts.packages(subject.name);
      item.state = found.length ? 'exists' : 'gone';
      item.detail = found.length ? quote(found.map((entry) => `${entry.path} declares ${entry.range}`)) : 'no package.json declares it';
      item.refs = found.map((entry) => entry.ref);
      const wanted = read.versions;
      if (wanted && found.length) {
        const behind = found.filter((entry) => stripRange(entry.range) !== wanted.to);
        if (!behind.length) out.noop = `every package.json already declares ${subject.name} ${wanted.to}`;
        if (wanted.from !== null) for (const entry of behind) if (stripRange(entry.range) !== wanted.from) out.blockers.push({ code: 'subject-gone', detail: `the request updates ${subject.name} from ${wanted.from}, but ${entry.path} declares ${entry.range}`, item: null });
        for (const entry of behind) { touch(entry.path, change, `declares ${subject.name} ${entry.range}`, entry.ref); const lock = entry.path.replace(/package\.json$/, 'package-lock.json'); if (facts.file(lock)) touch(lock, change, 'written again by npm install'); }
      }
    } else {
      const file = facts.file(`documentation/architecture/decisions/${subject.name}.md`);
      item.state = file ? 'exists' : 'not-seen';
      item.detail = file ? 'decision record' : 'no decision file of its own; it may be in the shared log';
      if (file) { item.refs = [file.ref]; touch(file.path, 'read', 'named by the request'); }
    }
    if (item.state === 'gone') gone.push(subject.name); else if (item.state !== 'absent' && item.state !== 'not-seen') present += 1;
    item.gaps = merge(item.gaps);
    out.capabilities.push(item);
  }
  if (gone.length && read.kind !== 'feature' && present === 0) out.blockers.push({ code: 'subject-gone', detail: `nothing the request names exists at this commit: ${quote(gone)}`, item: null });
  else if (gone.length) out.unknowns.push(`Not found at this commit: ${quote(gone)}. The request may describe an older version.`);

  if (![...paths.values()].some((entry) => entry.role === 'write' || entry.role === 'create')) {
    // Guess from words only to show a person where to look.
    const title = words(read.title).slice(0, 6);
    const tries = [title, ...title.flatMap((a, i) => title.slice(i + 1).map((b) => [a, b]))].filter((list) => list.length >= 2).slice(0, 12);
    for (const list of tries) { const hits = facts.pathsWith(list, 5); if (hits.length) { for (const file of hits) touch(file.path, 'candidate', `its path has the words ${list.join(', ')}`); break; } }
    out.unknowns.push('Which files must change is not known: the request names nothing that settles it.');
  }
  out.affected = [...paths.values()].sort((a, b) => order[a.role] - order[b.role] || compare(a.path, b.path));
  return out;
}

const layerOf = (path: string): 'migration' | 'worker' | 'client' | 'screen' | 'documentation' | 'packages' | 'tests' | 'tooling' =>
  path.startsWith('cloudflare-worker/sql/') ? 'migration' : /(?:^|\/)package(?:-lock)?\.json$/.test(path) ? 'packages' : /(?:^|\/)tests?\/|\.(?:test|spec)\./.test(path) ? 'tests'
    : path.startsWith('cloudflare-worker/') ? 'worker' : path.startsWith('frontend/src/lib/') ? 'client' : path.startsWith('frontend/') ? 'screen' : /\.md$/.test(path) || path.startsWith('documentation/') ? 'documentation' : 'tooling';

export function plan(input: PlanInput): Plan {
  const { facts, conventions, backlog, asOf } = input;
  if (!isUtc(asOf) || !isUtc(backlog.observedAt)) throw new AxalError('PLAN_INPUT_INVALID', 'times are UTC with milliseconds');
  if (backlog.repository !== facts.repository) throw new AxalError('PLAN_INPUT_INVALID', 'the backlog belongs to another repository');
  if (conventions.commit !== facts.commit) throw new AxalError('PLAN_INPUT_INVALID', 'the conventions were read at another commit');
  for (const { record } of [...backlog.issues, ...backlog.pulls]) if (record.repository !== facts.repository) throw new AxalError('PLAN_INPUT_INVALID', `#${record.number} belongs to another repository`);
  for (const { record, files } of backlog.pulls) if (files && files.number !== record.number) throw new AxalError('PLAN_INPUT_INVALID', `the files of #${files.number} were given for #${record.number}`);
  const read = intake(input.request);
  const scope = resolveSubjects(input, read);
  const { unknowns } = scope;
  const blockers: Blocker[] = [...scope.blockers];
  const block = (code: Blocker['code'], detail: string, item: number | null = null): void => { if (!blockers.some((known) => known.code === code && known.item === item && known.detail === detail)) blockers.push({ code, detail, item }); };

  // --- behaviour -------------------------------------------------------------
  const behaviour: Specification['behaviour'] = read.behaviour.map((item, index) => ({ id: `B${index + 1}`, text: item.text, line: item.line, testable: item.testable }));
  const derived = (text: string): void => { behaviour.push({ id: `B${behaviour.length + 1}`, text, line: null, testable: true }); };
  const writes = (): AffectedPath[] => scope.affected.filter((entry) => entry.role === 'write' || entry.role === 'create');
  if (read.kind === 'refactor' && writes().length) derived('Every test that passes before the change passes after it, unchanged, and no route, response or schema differs.');
  if (read.kind === 'dependency-update' && read.versions && writes().length) derived(`${quote(writes().filter((entry) => /package\.json$/.test(entry.path)).map((entry) => entry.path))} declares ${read.versions.name} ${read.versions.to}, and the lockfile agrees.`);
  if (!behaviour.some((item) => item.testable)) block('unclear-request', behaviour.length ? 'every statement is too vague to test' : 'the request states no behaviour that can be observed');
  for (const item of behaviour) if (!item.testable) unknowns.push(`${item.id} cannot be tested as written. The requester must say what is seen, or give a number.`);
  if (read.kind === 'unknown') block('kind-unknown', 'the request does not say whether it is a feature, a defect, a refactor or a dependency update');
  if (!read.title) block('unclear-request', 'the title is empty or was ignored');
  if (read.cut) block('too-large', 'part of the request was over a limit and was not read');
  if (read.ignored.length) unknowns.push(`${read.ignored.length} line${read.ignored.length > 1 ? 's' : ''} of the request were ignored. A person must read the original.`);
  const missing = missingConventions(conventions);
  if (missing.length) unknowns.push(`StudioOS no longer states these rules where they were: ${missing.join(', ')}.`);
  if (!conventions.filesHaveOneOwner || !conventions.expiredStillHeld || !conventions.states) block('conventions-missing', 'the rules on claims and file ownership could not be read');

  // --- migration ---------------------------------------------------------------
  const lines = read.text.split('\n');
  const schemaLines = lines.filter((line) => SCHEMA_CHANGE.test(line) && !read.exclusions.some((text) => line.includes(text)));
  for (const item of scope.capabilities) if (item.subject.kind === 'table' && (item.state === 'absent' || item.state === 'not-seen') && schemaLines.some((line) => line.includes(item.subject.name) && /\bcolumns?\b/i.test(line) && !/\b(?:new|add|create) (?:a |the )?(?:new )?`?\w+`? table\b/i.test(line))) unknowns.push(`No schema or code of this commit names the table ${item.subject.name}, so a column cannot be changed there. The request may use another name.`);
  const newTable = read.kind === 'feature' ? scope.capabilities.filter((item) => item.subject.kind === 'table' && (item.state === 'absent' || item.state === 'not-seen')).map((item) => item.subject.name) : [];
  const noChange = read.exclusions.some((text) => /\b(?:migration|schema)\b/i.test(text)) || /\b(?:no|without (?:a|any)) (?:schema change|migration)s?\b/i.test(read.text);
  // "Add a column" can be a column of a screen, so it is a schema change only beside a table name.
  const namesTable = schemaLines.some((line) => scope.tables.some((table) => line.includes(table)));
  const need: Specification['migration']['need'] = noChange || read.kind === 'dependency-update' || read.kind === 'refactor' && !schemaLines.length ? 'none' : namesTable || newTable.length ? 'required' : schemaLines.length || (read.kind === 'feature' && STORES.test(read.behaviour.map((item) => item.text).join('\n'))) ? 'unknown' : 'none';
  const destructive = need !== 'none' && schemaLines.some((line) => DESTRUCTIVE.test(line));
  if (noChange && (namesTable || newTable.length)) block('unclear-request', 'the request both changes a table and rules out a migration');
  if (need === 'unknown') unknowns.push('Whether this needs a schema change is not settled by the request.');
  const migrationPath = need === 'required' && conventions.migrationName ? `${MIGRATIONS}${conventions.migrationName.value}` : null;
  if (migrationPath) scope.affected.push({ path: migrationPath, role: 'create', basis: 'the naming rule for a new migration', status: null, ref: conventions.migrationName!.ref });
  const migration: Specification['migration'] = {
    need, destructive, tables: [...new Set(scope.tables)].sort(compare), path: migrationPath,
    implications: need !== 'required' ? [] : [
      'The deploy applies the migration before the new Worker, so the version in production must run against the new schema.',
      ...(conventions.appliedMigrationsFrozen ? ['An applied migration is never edited. Changes go in a new file.'] : []),
      ...(destructive ? ['It removes or renames something that code may still read. Split it: add the new form, move the readers, and remove the old form in a later release.'] : []),
    ],
    reversal: need !== 'required' ? [] : destructive ? ['Removed data cannot be brought back by reverting code. A restore point must be checked first.', 'Revert the code; the old form must still exist until the last step.'] : ['Revert the code and leave the added schema in place. Remove it only by a later migration.'],
  };

  // --- paths, context, impact -----------------------------------------------------
  const decisionPath = conventions.decisionFile?.value ?? null;
  const changed = writes().filter((entry) => entry.ref !== null && entry.role === 'write').map((entry) => entry.path);
  if (scope.affected.some((entry) => entry.role === 'read' && /never edited|only Session 1|not edited by hand|archived/.test(entry.basis)) && !writes().length) block('protected-path', 'the request names only files that a task may not edit');
  if (decisionPath && writes().length) scope.affected.push({ path: decisionPath, role: 'create', basis: 'each pull request records its decision', status: null, ref: conventions.decisionFile!.ref });
  const impact = facts.impact(changed);
  const tests = facts.tests(changed);
  const shipping = impact.hits.filter((file) => LIVE.has(file.status));
  const decisions = new Map<string, Specification['architecture']['decisions'][number]>();
  for (const path of changed.slice(0, SHOWN)) for (const decision of facts.decisions(path)) if (!decisions.has(decision.id)) decisions.set(decision.id, { id: decision.id, path, replaced: decision.replaced, ref: decision.ref });
  for (const decision of decisions.values()) if (decision.replaced) scope.obsolete.push({ path: decision.id, reason: 'a later decision replaced it, in whole or in part' });
  const layers = [...new Set(writes().map((entry) => layerOf(entry.path)))].sort(compare);
  const coverageGaps = merge([...impact.gaps, ...tests.gaps]);

  for (const subject of read.untouched) if (subject.kind === 'path') { const path = facts.file(subject.name) ? subject.name : facts.named(subject.name)[0] ?? subject.name; if (writes().some((entry) => entry.path === path)) block('unclear-request', `the request rules out a change to ${path}, and also names something in it to change`); }
  const ruledOut = new Set(read.untouched.map((subject) => (facts.file(subject.name) ? subject.name : facts.named(subject.name)[0])));
  const users = need === 'none' ? [] : scope.affected.filter((entry) => !ruledOut.has(entry.path) && entry.role === 'read' && entry.status !== null && LIVE.has(entry.status) && !entry.path.startsWith(MIGRATIONS));
  if (users.length) unknowns.push(`${users.length} shipped file${users.length > 1 ? 's use' : ' uses'} what this changes: ${quote(users.map((entry) => entry.path), 3)}. The request does not say which must change with it.`);

  // --- security -------------------------------------------------------------------
  const text = `${read.text}`;
  const routes = scope.capabilities.filter((item) => item.subject.kind === 'route');
  const newRoute = routes.filter((item) => item.state === 'absent' || item.state === 'not-seen' || item.state === 'partial');
  const security: Requirement[] = [];
  const demand = (rule: string, because: string, ref: SourceRef | null): void => { security.push({ rule, because, ref }); };
  if (routes.length || layers.includes('worker')) {
    if (OTHERS_DATA.test(text) || routes.length) demand("A route that reaches another user's data is gated on the narrowest role that needs it.", routes.length ? `the request names ${quote(routes.map((item) => item.subject.name))}` : "the request speaks of other people's data", conventions.narrowestRole?.ref ?? null);
    if (/\bon behalf of\b|\badmins?\b/i.test(text)) demand('A write on behalf of somebody else records the actor.', 'the request speaks of administrators or acting for others', conventions.actorRecorded?.ref ?? null);
  }
  if (need !== 'none' || scope.tables.length) demand('Request values that reach SQL are bound, never interpolated.', 'the change reads or writes a table', conventions.sqlBound?.ref ?? null);
  if (newRoute.length) unknowns.push(`Who may call ${quote(newRoute.map((item) => item.subject.name))} is not decided here. The requester must name the role.`);

  // --- tests -----------------------------------------------------------------------
  const required: RequiredTest[] = tests.hits.slice(0, SHOWN).map((hit) => ({ kind: 'existing' as const, name: hit.path, reason: hit.distance <= 1 ? 'uses a changed file directly' : `reaches a changed file in ${hit.distance} steps`, ref: hit.ref }));
  const fresh = (name: string, reason: string): void => { required.push({ kind: 'new', name, reason, ref: null }); };
  if (read.kind === 'defect') fresh('A test that fails before the fix and passes after it', 'proves that the defect was reproduced');
  for (const item of behaviour) if (item.testable && item.line !== null) fresh(`Observes ${item.id}`, item.text);
  // What a changed route refuses now, it must still refuse. The request can only change that by saying so.
  const kept = [...new Map(scope.kept.map((item) => [`${item.route} ${item.who} ${item.status} ${item.code}`, item])).values()].map((item) => ({ ...item, text: `${item.route} still answers ${item.status}${item.code ? ` ${item.code}` : ''} to ${WHO[item.who] ?? item.who}.` }));
  if (kept.length > SHOWN) unknowns.push(`${kept.length - SHOWN} more refusals of the changed routes are not listed. Compare the workflow trace before and after.`);
  kept.splice(SHOWN);
  for (const item of kept) if (!item.certain) unknowns.push(`Whether ${item.route} answers ${item.status} there can be changed by an outer catch. See the answer before you rely on it.`);
  for (const item of kept) fresh(item.text, 'the present code refuses this caller');
  if (routes.length) fresh('Refuses a caller with no session, the wrong role and the wrong project', 'a route is added or changed');
  if (need === 'required') fresh('Applies the migration to the baseline schema, and runs the present readers against the result', 'the schema changes');
  required.push({ kind: 'suite', name: conventions.testCommand?.value ?? 'the full test suite of StudioOS', reason: 'the list above is a guide and never a reason to skip the suite', ref: conventions.testCommand?.ref ?? null });

  // --- risk and effort ----------------------------------------------------------------
  const high: string[] = [];
  const medium: string[] = [];
  if (destructive) high.push('the schema change removes or renames something');
  if (MONEY.test(text)) high.push('it concerns money');
  if (IDENTITY.test(text)) high.push('it concerns sign-in, roles or secrets');
  const gatesTouched = writes().filter((entry) => /^\.github\/|^scripts\/|^merge-control\/|^wrangler[\w.-]*\.toml$/.test(entry.path)).map((entry) => entry.path);
  if (gatesTouched.length) high.push(`it changes delivery or release controls: ${quote(gatesTouched)}`);
  if (need === 'required' && !destructive) medium.push('it changes the schema');
  if (need === 'unknown') medium.push('whether the schema changes is open');
  if (routes.length) medium.push('it changes or adds an API route');
  if (shipping.length > 25) medium.push(`${shipping.length} shipped files depend on the changed ones`);
  if (!writes().length) medium.push('the files to change are not known');
  if (read.kind === 'dependency-update') medium.push('code of others enters the build');
  if (read.versions?.from && read.versions.from.split('.')[0] !== read.versions.to.split('.')[0]) high.push('it is a major version step');
  const level = high.length || medium.length >= 3 ? 'high' : medium.length ? 'medium' : 'low';

  // --- steps -------------------------------------------------------------------------
  const pathsIn = (layer: ReturnType<typeof layerOf>): string[] => writes().filter((entry) => layerOf(entry.path) === layer && entry.path !== decisionPath).map((entry) => entry.path);
  const steps: Step[] = [];
  const step = (id: string, title: string, paths: string[], ...dependsOn: string[]): void => { steps.push({ id, title, paths, dependsOn: dependsOn.filter((other) => steps.some((known) => known.id === other)), wave: 0, doneWhen: [] }); };
  if (!writes().length) step('locate', 'Find the files that must change, and plan again', []);
  if (read.kind === 'defect') step('reproduce', 'Reproduce the defect with a failing test', []);
  if (read.kind === 'refactor') step('characterise', 'Confirm that tests cover the present behaviour, and add the missing ones', []);
  const first = ['locate', 'reproduce', 'characterise'];
  if (migrationPath) step('migration', 'Write the migration', [migrationPath], ...first);
  if (pathsIn('packages').length) step('packages', 'Update the declared version and the lockfile', pathsIn('packages'), ...first);
  if (pathsIn('worker').length) step('worker', 'Change the Worker', pathsIn('worker'), ...first, 'migration', 'packages');
  if (pathsIn('client').length) step('client', 'Change the API client', pathsIn('client'), ...first, 'worker', 'packages');
  const screen = SCREEN.test(read.behaviour.map((item) => item.text).join('\n')) && read.kind === 'feature';
  if (screen) { unknowns.push('The request describes a screen. If no approved design covers it, the task needs one first.'); }
  if (pathsIn('screen').length) step('screen', 'Change the screen', pathsIn('screen'), ...first, 'worker', 'client', 'packages');
  if (pathsIn('tooling').length) step('tooling', 'Change scripts or configuration', pathsIn('tooling'), ...first, 'packages');
  const code = ['migration', 'packages', 'worker', 'client', 'screen', 'tooling'];
  step('tests', 'Write and run the required tests', pathsIn('tests'), ...first, ...code);
  if (decisionPath && writes().length) step('documentation', 'Record the decision and correct the documents', [decisionPath, ...pathsIn('documentation')], ...code);
  step('review', 'Review by a person who did not write it', [], 'tests', 'documentation');
  const ordered = orderSteps(steps);

  // --- backlog ------------------------------------------------------------------------
  const key = idempotencyKey(facts.repository, read);
  const own = writes().filter((entry) => !/[<>]/.test(entry.path)).map((entry) => entry.path);
  // A record may still use the old name of a renamed file.
  const named = read.subjects.filter((subject) => subject.kind === 'path').map((subject) => subject.name);
  const found = search(backlog, { title: read.title, subjects: read.subjects, paths: [...new Set([...own, ...named])], key, mentions: read.mentions, partOf: null }, facts);
  const issues = new Map(backlog.issues.map((item) => [item.record.number, item]));
  const ageMs = parseUtc(asOf) - parseUtc(backlog.observedAt);
  if (ageMs < 0 || ageMs > (input.maxAgeMs ?? DEFAULT_MAX_AGE_MS)) block('backlog-stale', ageMs < 0 ? 'the backlog was read after the time given' : 'the backlog was read too long ago');
  if (!backlog.coverage.complete || backlog.coverage.gaps.length) block('backlog-incomplete', `a duplicate could be missing: ${quote(backlog.coverage.gaps.map((gap) => `${gap.resource} ${gap.code}`)) || 'the read was not complete'}`);

  let intended: Proposal['intended'] = 'create';
  let target: number | null = null;
  let reason = 'no open record covers this request';
  const same = found.related.filter((item) => item.relation === 'same-plan');
  const samePlan = same.find((item) => item.state === 'open') ?? same[0];
  const reopened = found.related.filter((item) => item.relation === 'reopened' && item.kind === 'issue');
  const namedOpen = found.related.filter((item) => item.kind === 'issue' && item.state === 'open' && read.mentions.includes(item.number) && (item.relation === 'duplicate' || item.relation === 'reopened'));
  if (samePlan) {
    target = samePlan.number;
    if (same.filter((item) => item.state === 'open').length > 1) block('duplicate', `more than one open issue holds this plan: ${quote(same.map((item) => `#${item.number}`))}`, target);
    if (samePlan.state === 'open') { intended = 'update'; reason = `#${target} already holds this plan, and the plan has changed`; }
    else if (samePlan.stateReason === 'not_planned') { intended = 'no-op'; reason = `#${target} held this plan and was closed as not planned`; block('declined-before', `#${target} was closed as not planned; only a person can bring it back`, target); }
    else if (read.kind === 'defect') { intended = 'update'; reason = `#${target} held this plan and was closed; the defect is reported again`; }
    else { intended = 'no-op'; reason = `#${target} held this plan and was closed as done`; }
  } else if (namedOpen.length === 1) { intended = 'update'; target = namedOpen[0]!.number; reason = `the request names #${target}, which covers the same work`; }
  else if (reopened.length === 1) { intended = 'update'; target = reopened[0]!.number; reason = `#${target} was reopened and covers the same work`; }
  if (scope.noop !== null) { intended = 'no-op'; reason = scope.noop; target = samePlan?.number ?? null; }
  if (intended !== 'no-op') for (const item of found.related) {
    if (item.number === target && item.kind === 'issue') continue;
    if (item.relation === 'reopened') block('duplicate', `#${item.number} was reopened and covers the same work`, item.number);
    if (item.relation === 'superseded' && !found.related.some((other) => other.number === item.replacedBy) && item.covers) block('duplicate', `#${item.number} covered this work and was replaced by #${item.replacedBy}, which was not read`, item.number);
    if (item.relation !== 'duplicate') continue;
    if (item.state === 'open') block('duplicate', `${item.kind === 'pull' ? 'pull request ' : ''}#${item.number} may be the same work: ${quote(item.evidence, 3)}`, item.number);
    else if (item.stateReason === 'not_planned') block('declined-before', `#${item.number} was closed as not planned: ${quote(item.evidence, 3)}`, item.number);
    else if (read.kind === 'feature') block('duplicate', `#${item.number} may have delivered this already: ${quote(item.evidence, 3)}`, item.number);
    else unknowns.push(`#${item.number} is closed and looks like the same problem. A person must say whether it has come back.`);
  }
  if (found.retrieval.truncated) {
    unknowns.push(`Only ${CANDIDATE_LIMIT} candidates and replacements could be compared.`);
    if (intended === 'create') block('backlog-incomplete', 'the bounded duplicate search did not settle whether a new issue is needed');
  }

  // --- leases and other writers ----------------------------------------------------------
  const records = new Map<string, { kind: 'issue' | 'pull' | 'claim'; number: number; digest: string }>();
  const claimOf = (issue: number) => backlog.claims.filter((claim) => claim.issue === issue);
  const note = (kind: 'issue' | 'pull', number: number): void => {
    if (kind === 'issue') {
      const item = issues.get(number);
      if (item) records.set(`issue ${number}`, { kind, number, digest: digestOf({ record: item.record.evidenceDigest, updatedAt: item.record.updatedAt, facts: item.facts, milestone: item.milestone }) });
      records.set(`claim ${number}`, { kind: 'claim', number, digest: digestOf(claimOf(number)) });
    } else for (const item of backlog.pulls) if (item.record.number === number) records.set(`pull ${number}`, { kind, number, digest: digestOf({ record: item.record.evidenceDigest, files: item.files?.evidenceDigest ?? null }) });
  };
  const leased = (issue: number, what: string): void => {
    const claims = claimOf(issue);
    for (const claim of claims) {
      if (claim.state === 'unknown') block('lease-unknown', `the claim on ${what} could not be read: ${claim.reason}`, issue);
      else block('lease-held', `${claim.slot} holds the claim on ${what}${claim.expired ? '; it has expired, and is still held until it is released' : ''}`, issue);
    }
    if (claims.length) return;
    if (!backlog.claimsComplete) block('lease-unknown', `the claims were not all read, so ${what} may be held`, issue);
    else if (issues.get(issue)?.record.labels.includes('state:in-progress')) block('lease-unknown', `${what} is marked in progress, but no claim was found`, issue);
  };
  if (intended !== 'no-op') {
    if (target !== null) leased(target, `#${target}`);
    // A record can own a renamed file by its old name. With no file settled, the likely ones stand in.
    const settled = [...own, ...named.filter((path) => !facts.file(path)), ...own.flatMap((path) => facts.previousPaths?.(path) ?? [])];
    const guessed = scope.affected.filter((entry) => entry.role === 'candidate').map((entry) => entry.path);
    const others = holders(backlog, own.length ? settled : [...settled, ...guessed], target);
    for (const { number, path } of others.issues) { block('path-owned', `#${number} is open and owns ${path}`, number); note('issue', number); }
    for (const { number, path } of others.pulls) { block('path-conflict', `pull request #${number} is open and changes ${path}`, number); note('pull', number); }
    for (const { record } of backlog.pulls) if (target !== null && record.state === 'open' && record.closes.includes(target)) { block('duplicate', `pull request #${record.number} is open and closes #${target}`, record.number); note('pull', record.number); }
    if (others.unreadPulls.length) block('pull-files-unread', `the changed files of ${others.unreadPulls.length} open pull requests are not fully known: ${quote(others.unreadPulls.map((number) => `#${number}`))}`);
    if (others.unreadIssues.length) block('issue-body-unread', `${others.unreadIssues.length} open issues were not read, so they may own these files or hold this plan: ${quote(others.unreadIssues.map((number) => `#${number}`))}`);
  }
  if (target !== null) note('issue', target);
  const related: RelatedItem[] = found.related.slice(0, SHOWN_LIMIT);
  for (const item of related) note(item.kind, item.number);
  const dependsOn = read.dependsOn.filter((issue) => issue !== target);
  if (target !== null && read.dependsOn.includes(target)) block('dependency-cycle', `the request waits on #${target}, which is its own issue`, target);
  const ownIssue = target === null ? undefined : issues.get(target);
  const wait = (issue: number): readonly number[] => (issue === (target ?? 0) ? dependsOn : issues.get(issue)?.facts?.dependsOn ?? []);
  const circle = target !== null ? cycleThrough(target, wait) : null;
  if (circle) block('dependency-cycle', `these issues wait on each other: ${circle.map((issue) => `#${issue}`).join(' → ')}`, target);
  // What the request names, and then what those issues wait for in their turn.
  const dependencies: ExternalDependency[] = [];
  const queue = dependsOn.map((issue) => ({ issue, via: null as number | null }));
  for (let at = 0; at < queue.length && dependencies.length < 200; at += 1) {
    const { issue, via } = queue[at]!;
    if (dependencies.some((item) => item.issue === issue)) continue;
    const found = issues.get(issue);
    const state = !found ? 'unknown' : found.record.state === 'closed' && ['not_planned', 'duplicate'].includes(found.record.stateReason ?? '') ? 'declined' : found.record.state;
    dependencies.push({ issue, state, via });
    if (state === 'open') for (const next of found!.facts?.dependsOn ?? []) queue.push({ issue: next, via: issue });
  }
  if (ownIssue?.facts?.dependsUnclear) unknowns.push(`#${target} speaks of a dependency that it does not name as an issue.`);
  for (const item of dependencies) if (item.state === 'open' && issues.get(item.issue)?.facts?.dependsUnclear) unknowns.push(`#${item.issue} speaks of a dependency that it does not name as an issue, so the request may wait for more than is listed.`);
  for (const item of dependencies) if (item.state === 'declined') unknowns.push(`#${item.issue} was closed without being done, and ${item.via === null ? 'the request' : `#${item.via}`} waits for it.`);
  for (const item of dependencies) { note('issue', item.issue); if (item.state === 'unknown') unknowns.push(`The state of #${item.issue}, which the request waits on, was not read.`); }

  // --- ownership ----------------------------------------------------------------------------
  const targetIssue = target === null ? undefined : issues.get(target);
  const slotLabels = targetIssue?.record.labels.map((label) => /^slot:(S\d{2}|chatgptpro)$/i.exec(label)?.[1]?.toUpperCase()).filter((slot): slot is string => slot !== undefined) ?? [];
  const load = new Map<string, number>();
  if (conventions.slots && conventions.excludedSlots) for (let n = conventions.slots.value.first; n <= conventions.slots.value.last; n += 1) { const slot = `S${String(n).padStart(2, '0')}`; if (!conventions.excludedSlots.value.includes(slot)) load.set(slot, 0); }
  for (const { record } of backlog.issues) if (record.state === 'open') for (const label of record.labels) { const slot = /^slot:s(\d{2})$/i.exec(label)?.[1]; if (slot && load.has(`S${slot}`)) load.set(`S${slot}`, load.get(`S${slot}`)! + 1); }
  const lightest = [...load].sort((a, b) => a[1] - b[1] || compare(a[0], b[0]))[0]?.[0];
  const ownership: Specification['ownership'] = slotLabels.length === 1 ? { slot: slotLabels[0]!, basis: `#${target} carries this slot label`, milestone: targetIssue?.milestone ?? null }
    : { slot: null, basis: `Session 1 assigns the slot${lightest && backlog.coverage.complete ? `; ${lightest} has the fewest open issues in this snapshot` : ''}`, milestone: targetIssue?.milestone ?? null };

  // --- acceptance, documents, reversal ------------------------------------------------------------
  const acceptance: AcceptanceCriterion[] = [];
  // Each criterion names the steps that must meet it. A step that this plan does not have is left out, and the tests step is always there.
  const accept = (what: string, source: AcceptanceCriterion['source'], checkedBy: string, ...at: string[]): void => {
    const id = `A${acceptance.length + 1}`;
    acceptance.push({ id, text: what, source, checkedBy });
    const owners = ordered.filter((item) => at.includes(item.id));
    for (const item of owners.length ? owners : ordered.filter((item) => item.id === 'tests')) item.doneWhen.push(id);
  };
  for (const item of behaviour) if (item.testable) accept(item.text, item.line === null ? 'derived' : 'request', item.line === null ? 'the full suite' : `the new test for ${item.id}`, ...(item.line === null && read.kind === 'dependency-update' ? ['packages'] : ['reproduce', 'tests']));
  for (const item of security) accept(item.rule, item.ref ? 'repository-rule' : 'derived', 'a test of a refused caller, and review', 'worker', 'tests');
  for (const item of kept) accept(item.text, 'present-code', 'a new or existing test of this caller', 'worker', 'tests');
  if (need === 'required') accept('The Worker version now in production runs against the new schema.', 'derived', 'the migration test', 'migration');
  accept('Every required test and check passes on the exact commit that is reviewed.', 'derived', 'CI on that commit', 'review');
  const documentation: Specification['documentation'] = [];
  if (decisionPath && writes().length) documentation.push({ path: decisionPath, change: 'Record the decision under the number of the issue.' });
  for (const entry of scope.affected) if (entry.role === 'write' && /\.md$/.test(entry.path)) documentation.push({ path: entry.path, change: 'Named by the request.' });
  if (read.kind === 'feature' || layers.includes('screen')) documentation.push({ path: 'the Help guide of this feature', change: 'State the Help impact in the pull request, or say why there is none.' });
  const reversal = [need === 'required' ? migration.reversal[0]! : 'Revert the pull request. No stored data has to be undone.', 'Reverse it when an acceptance criterion fails on the released commit, or when a caller that was served before is refused.'];
  if (need === 'unknown') reversal[0] = 'Reverting the code is enough only if no schema change turns out to be needed.';

  // --- effort: pieces of work that this plan can count ------------------------------------------------
  const low = Math.max(1, writes().length + required.filter((test) => test.kind === 'new').length);
  const near = shipping.filter((file) => file.distance === 1).length;
  const guesses = scope.affected.filter((entry) => entry.role === 'candidate').length;
  const highEffort = low + Math.min(near, 40) + guesses + unknowns.length + (destructive ? 3 : 0);
  const effort: Specification['effort'] = {
    low, high: highEffort, unit: 'work-items', calibrated: false, uncertainty: !writes().length || unknowns.length >= 4 ? 'high' : unknowns.length || highEffort > 2 * low ? 'medium' : 'low',
    basis: [`${writes().length} files to change or add`, `${required.filter((test) => test.kind === 'new').length} new tests`, `up to ${Math.min(near, 40)} shipped files that use them directly`, `${unknowns.length} open questions`],
  };

  const specification: Specification = {
    title: read.title, kind: read.kind, kindBasis: read.kindBasis, behaviour, exclusions: read.exclusions, subjects: read.subjects, capabilities: scope.capabilities, affected: scope.affected,
    architecture: { decisions: [...decisions.values()].slice(0, SHOWN), impacted: { total: impact.hits.length, shown: impact.hits.slice(0, SHOWN).map(({ path, distance }) => ({ path, distance })), truncated: impact.truncated || impact.hits.length > SHOWN }, layers },
    risk: { level, reasons: [...high, ...medium] }, effort, steps: ordered, dependencies, migration, security,
    tests: { required, existingTotal: tests.hits.length, complete: changed.length > 0 && !tests.truncated && !coverageGaps.length && tests.hits.length <= SHOWN, maySkip: false },
    acceptance, documentation, obsoleteSources: scope.obsolete, reversal, ownership, unknowns: [...new Set(unknowns)],
  };
  if (changed.length && coverageGaps.length) specification.unknowns.push(`The list of tests and dependants may be incomplete: ${quote(coverageGaps.map((gap) => `${gap.reason} (${gap.count})`), 3)}.`);

  // --- proposal ----------------------------------------------------------------------------------------
  const body = renderBody(specification, related);
  const digest = bodyDigest(body);
  if (samePlan?.state === 'open' && intended === 'update' && issues.get(samePlan.number)?.facts?.plan?.body === digest) { intended = 'no-op'; reason = `#${samePlan.number} already holds this exact plan`; }
  if (intended === 'no-op') for (let i = blockers.length - 1; i >= 0; i -= 1) if (blockers[i]!.code !== 'declined-before' && blockers[i]!.code !== 'backlog-stale' && blockers[i]!.code !== 'backlog-incomplete') blockers.splice(i, 1);
  const operation: Proposal['operation'] = blockers.length ? 'defer' : intended;
  const full = `${body}\n${marker(key, digest, facts.commit)}`;
  const areas = ['task', ...(layers.includes('worker') || layers.includes('migration') ? ['worker'] : []), ...(layers.includes('client') || layers.includes('screen') ? ['frontend'] : [])];
  const diff: FieldChange[] = [];
  // A deferred plan keeps its diff, so a reviewer sees what waits. Nothing here can send it.
  if (intended === 'create') diff.push({ field: 'title', change: 'set', from: null, to: read.title }, { field: 'body', change: 'set', from: null, to: full }, ...areas.map((label): FieldChange => ({ field: 'labels', change: 'add', from: null, to: label })));
  if (intended === 'update' && targetIssue) {
    if (targetIssue.record.state === 'closed') diff.push({ field: 'state', change: 'set', from: 'closed', to: 'open' });
    diff.push({ field: 'body', change: targetIssue.facts?.plan ? 'set' : 'append', from: targetIssue.facts?.plan ? `plan body ${targetIssue.facts.plan.body}` : null, to: full });
    for (const label of areas) if (!targetIssue.record.labels.includes(label)) diff.push({ field: 'labels', change: 'add', from: null, to: label });
  }
  blockers.sort((a, b) => compare(a.code, b.code) || (a.item ?? 0) - (b.item ?? 0) || compare(a.detail, b.detail));
  const proposal: Proposal = {
    operation, intended, target, baseline: targetIssue ? { updatedAt: targetIssue.record.updatedAt, evidenceDigest: targetIssue.record.evidenceDigest } : null,
    diff, reason, blockers, idempotencyKey: key, remoteMutation: 'disabled', requiresHumanReview: true,
  };
  const content = {
    schemaVersion: PLAN_SCHEMA, plannerVersion: PLANNER_VERSION, repository: facts.repository, commit: facts.commit,
    ignored: read.ignored, specification, related, retrieval: found.retrieval, proposal,
  };
  const inputs = {
    requestDigest: digestOf({ title: input.request.title.toWellFormed(), body: input.request.body.toWellFormed(), kind: input.request.kind ?? null }), conventionsDigest: conventions.digest, backlogObservedAt: backlog.observedAt,
    records: [...records.values()].sort((a, b) => compare(a.kind, b.kind) || a.number - b.number),
  };
  return { ...content, asOf, inputs, digest: planDigest({ ...content, asOf, inputs, digest: '' }) };
}

/** Digest of a plan without the two times, so a later replay of equal facts is equal. */
export function planDigest(value: Plan): string {
  const { asOf: _asOf, digest: _digest, inputs: { backlogObservedAt: _at, ...inputs }, ...rest } = value;
  return digestOf({ ...rest, inputs });
}
