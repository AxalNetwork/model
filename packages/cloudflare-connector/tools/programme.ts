/**
 * The plan for the first live reads: for each operation the exact request, scope, permission, expected
 * answer, checks, redaction, limit and receipt. Everything comes from the registries, so the plan cannot
 * name an operation that does not exist or forget one. It permits nothing.
 *
 *   node packages/cloudflare-connector/tools/programme.ts                  lists the batches
 *   node packages/cloudflare-connector/tools/programme.ts approval <batch> prints a draft for the owner to complete and sign
 *   node packages/cloudflare-connector/tools/programme.ts setup <batch>    prints drafts of the manifest and the rate policy
 */
import { digestOf } from '../contracts.ts';
import { createHostRegistry, createRegistry } from '../architecture/define.ts';
import { hostOperations } from '../architecture/host-operations.ts';
import { coreOperations } from '../architecture/operations.ts';
import { INTERFACE_VERSION, type Field, type Operation } from '../architecture/types.ts';
import { toolName, toolPins } from '../mcp/tools.ts';
import { checksOf, prerequisites } from './docs.ts';
import type { Extract } from './openapi.ts';
import { RATE_WINDOW_MS } from '../security/policy.ts';
import type { Caller } from './qualification.ts';

/** How many calls one observation has, and how they differ. */
export type PlanStep = { pageSize: number | null; next: boolean };
export type Observation = { /** `every`: the profile has `*` for this kind. `named`: it names one resource, or the kind has no list in this read. */ profile: 'every' | 'named'; steps: PlanStep[] };
export type Entry = {
  operation: string; operationDigest: string; tool: string | null; toolPin: string | null; audience: 'client' | 'host';
  /** Reads with the same permission are approved together, so that one token needs one permission. */
  batch: string;
  request: { protocol: 'rest' | 'graphql'; method: string; path: string; fixed: string | null };
  scope: { level: 'account' | 'zone'; resources: string; input: string[]; approval: 'grant' | 'exact'; accountWide: boolean; /** The profile names `*` for this kind, because a list of named resources has no pages. */ everyResource: boolean };
  permission: { use: string; accepted: readonly string[]; basis: Operation['permission']['basis'] };
  expected: { status: 200; shape: 'one' | 'list'; at: string; fields: { name: string; type: string; required: boolean }[] };
  checks: string[];
  /** What must be confirmed or corrected, because Cloudflare's document leaves it open. */
  open: string[];
  redaction: { replaced: string[]; typeOnly: string[] };
  /** Each is evidence of its own, with a receipt of its own. A profile that names everything cannot show that the rest stays hidden. */
  observations: Observation[];
  /** Requests of one observation without retries, and the limit to open for it. The second attempt has to fit. */
  budget: { requests: number; limit: number; credentialChecks: number };
  callers: Caller[];
};
export type Batch = { id: string; audience: 'client' | 'host' | 'exact'; permission: string; operations: string[]; requests: number; limit: number };

const typeText = (f: Field): string => (f.type === 'ref' ? `${f.kind} ${f.by}, masked when outside the profile` : f.type === 'param' ? 'the jurisdiction asked for' : f.type === 'list' ? `list of ${Object.entries(f.fields).map(([n, x]) => `${n}: ${typeText(x)}`).join(', ')}` : f.type === 'strings' ? 'list of strings' : f.type);
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
/** The narrowest group: a metadata group reads no contents. Otherwise the first in the registry. */
const narrowest = (o: Operation): string => o.permission.anyOf.find((g) => /\bMetadata Read$/.test(g)) ?? String(o.permission.anyOf[0]);
/** Two small pages and one large one show that paging loses nothing. Zones are always named, so the connector joins their pages itself. */
const stepsOf = (o: Operation): PlanStep[] => {
  const p = o.pagination;
  return p.style === 'none' || o.result.shape === 'one' || o.result.key?.kind === 'zone' ? [{ pageSize: null, next: false }] : [{ pageSize: p.minPerPage, next: false }, { pageSize: p.minPerPage, next: true }, { pageSize: p.maxPerPage, next: false }];
};

export function programme(extract: Extract): Entry[] {
  const core = createRegistry(coreOperations), host = createHostRegistry(hostOperations), pins = toolPins(core.operations);
  return [core, host].flatMap((registry) => registry.operations.map((o): Entry => {
    const r = o.request, isHost = o.exposure === 'host', use = narrowest(o), paged = stepsOf(o), every = paged.length > 1 && o.result.key !== undefined, observations: Observation[] = [{ profile: every ? 'every' : 'named', steps: paged }, ...(every ? [{ profile: 'named' as const, steps: [{ pageSize: null, next: false }] }] : [])], contract = extract.contracts[o.id], fields = Object.entries(o.result.fields);
    const untyped = Object.entries(contract?.response ?? {}).filter(([, t]) => t.includes('untyped')).map(([p]) => p);
    const replaced = [...fields.filter(([, f]) => ['string', 'ref', 'strings'].includes(f.type)), ...fields.filter(([, f]) => f.type === 'list')].map(([n]) => n), requests = observations.reduce((n, x) => n + x.steps.length, 0);
    return {
      operation: o.id, operationDigest: registry.digestOf(o.id), tool: isHost ? null : toolName(o.id), toolPin: isHost ? null : pins[toolName(o.id)] ?? null, audience: isHost ? 'host' : 'client',
      batch: `${isHost ? 'host' : o.approval === 'exact' ? 'exact' : 'client'}-${slug(use)}`,
      request: { protocol: r.protocol, method: r.protocol === 'graphql' ? 'POST' : r.method, path: r.protocol === 'graphql' ? '/graphql' : r.path, fixed: r.protocol === 'graphql' ? 'a fixed query' : r.method === 'POST' ? (r.body['sql'] === undefined ? 'a fixed body' : String(r.body['sql'])) : null },
      scope: { level: o.scope, resources: prerequisites(o).resources, input: ['target', ...(o.scope === 'zone' ? ['zone'] : []), ...Object.keys(o.input), ...(paged.length > 1 ? ['pageSize'] : [])], approval: o.approval === 'exact' ? 'exact' : 'grant', accountWide: o.accountWide === true, everyResource: every },
      permission: { use, accepted: o.permission.anyOf, basis: o.permission.basis },
      expected: { status: 200, shape: o.result.shape, at: o.result.at, fields: fields.map(([name, f]) => ({ name, type: typeText(f), required: 'required' in f && f.required === true })) },
      checks: checksOf(o),
      open: [
        ...(o.permission.basis === 'openapi' ? [] : ['permission: the API document does not name it for this path']),
        ...(o.permission.anyOf.length > 1 ? [`permission: whether "${use}" alone is enough`] : []),
        ...(o.pagination.style === 'page' && o.pagination.total === 'empty_page' ? ['paging: no total, so the end is an empty page'] : []),
        ...(contract ? untyped.length ? [`answer: no type in the document for ${untyped.join(', ')}`] : [] : ['answer: GraphQL is not in the document']),
        ...(/needs|only|enterprise|not |depend/i.test(o.entitlement) ? [`plan: ${o.entitlement}`] : []),
      ],
      redaction: { replaced, typeOnly: fields.filter(([, f]) => ['integer', 'number', 'boolean', 'json'].includes(f.type)).map(([n]) => n) },
      observations, budget: { requests, limit: requests * 2, credentialChecks: 1 },
      callers: isHost ? ['host'] : ['code', 'claude-code', 'codex', 'local-model'],
    };
  }));
}

export function batches(entries: readonly Entry[]): Batch[] {
  const by = Map.groupBy(entries, (e) => e.batch);
  const rank = { client: 0, exact: 1, host: 2 };
  return [...by].map(([id, list]): Batch => {
    const audience = id.split('-')[0] as Batch['audience'], callers = list[0]?.callers.length ?? 1;
    return { id, audience, permission: String(list[0]?.permission.use), operations: list.map((e) => e.operation).sort(), requests: list.reduce((n, e) => n + e.budget.requests, 0) * callers, limit: list.reduce((n, e) => n + e.budget.limit, 0) * callers };
  }).sort((a, b) => rank[a.audience] - rank[b.audience] || (a.id < b.id ? -1 : 1));
}
/** Changes with any part of the plan. An approval that quotes it is about exactly this plan. */
export const programmeDigest = (entries: readonly Entry[]): string => digestOf(entries);

/** An unsigned draft in the form of tools/qualification.ts. Null stands for what only the owner can say, so it does not validate. */
export function approvalDraft(entries: readonly Entry[], id: string): Record<string, unknown> {
  const batch = batches(entries).find((b) => b.id === id);
  if (!batch) throw new Error(`there is no batch ${id}`);
  const wanted = entries.filter((e) => e.batch === id).sort((a, b) => (a.operation < b.operation ? -1 : 1));
  return { kind: 'approval', signedBy: null, at: null, operations: wanted.map((e) => ({ operation: e.operation, operationDigest: e.operationDigest })), scopeDigest: null, operator: null, notBefore: null, notAfter: null, maxRequests: batch.limit, reference: null };
}

/** Few requests, so a mistake stops early: a twentieth of what Cloudflare allows, and still enough for every caller of one operation. */
export const TRIAL_RATE = { windowMs: RATE_WINDOW_MS, requestsPerWindow: 60, graphqlPerWindow: 10, requestsPerOperation: 20 } as const;
/** What the host needs for a batch, with its one read permission. Null stands for what only the owner can say, so neither part validates. */
export function setupDraft(entries: readonly Entry[], id: string): { manifest: Record<string, unknown>; ratePolicy: Record<string, unknown> } {
  const batch = batches(entries).find((b) => b.id === id);
  if (!batch) throw new Error(`there is no batch ${id}`);
  const zones = entries.some((e) => e.batch === id && (e.scope.level === 'zone' || e.operation === 'zones.list')) ? null : [];
  return {
    manifest: { schemaVersion: '2.0.0', kind: 'CloudflareCredentialManifest', project: null, environment: null, credentialRef: 'trial-read', revision: 1, secretRef: null, tokenType: 'account', tokenId: null, accountId: null, zones, r2Jurisdictions: [], permissionGroups: [batch.permission], rateGroup: 'trial', issuedAt: null, expiresAt: null },
    ratePolicy: { schemaVersion: '1.0.0', kind: 'CloudflareRatePolicy', rateGroup: 'trial', revision: 1, ...TRIAL_RATE, scopes: [{ accountId: null, environment: null }] },
  };
}

const code = (s: string): string => `\`${s}\``, cell = (s: string): string => s.replaceAll('|', '\\|');
const NOTE = '<!-- Generated by tools/docs.ts from the operation registries. Do not edit. -->';
export function programmePage(entries: readonly Entry[], live: string): string {
  const client = entries.filter((e) => e.audience === 'client').length;
  return [
    '# Programme for the first live reads', '', NOTE, '',
    `Version ${INTERFACE_VERSION}, ${entries.length} operations: ${client} for clients and ${entries.length - client} for trusted host code. For [#63](https://github.com/AxalNetwork/model/issues/63).`, '',
    `**This is a plan and no permission.** ${live} What the owner has to decide is in the [approval packet](approval-packet.md), and how to work is in the [runbook](runbook.md).`, '',
    `Digest of this plan: ${code(programmeDigest(entries))}`, '',
    '## The same for every operation', '',
    '- **Endpoint:** `https://api.cloudflare.com/client/v4`, no redirect, no retry.',
    '- **Before the read:** `preflight` shows only this operation as ready. A second account and a name outside the profile are refused, and no request is counted.',
    '- **After the read:** the grant is revoked, and the next call is refused without a request. The audit log of the account shows reads only.',
    '- **Answer:** status 200 and `success: true`. Any other type or a missing required field ends the read with `RESPONSE_DRIFT`.',
    '- **Redaction:** the evidence holds only fields that the connector reads. Names, ids, text and times get stand-ins made with a random key. Numbers become 0 or 1, booleans `true`, and free JSON is emptied. Page numbers and totals stay. Tokens and texts of errors are never kept.',
    '- **Requests:** `limit` allows one repetition by hand. The check of the credential is one more request in a limit of its own.',
    '- **Receipt:** one for each caller and each observation, with the digest of the evidence from `tools/replay.ts`, signed by the operator. It counts only after `verify` and the signature of another person. See [Live results](docs.md#live-results).', '',
    '| Operation | Batch | Requests | Limit |', '| --- | --- | --- | --- |', ...entries.map((e) => `| [${e.operation}](#${e.operation.replaceAll('.', '')}) | ${code(e.batch)} | ${e.budget.requests} | ${e.budget.limit} |`), '',
    ...entries.flatMap((e) => [
      `## ${e.operation}`, '',
      `- **Method:** ${code(`${e.request.method} ${e.request.path}`)}${e.request.fixed === null ? '' : e.request.fixed.startsWith('a fixed') ? `, ${e.request.fixed}` : `, fixed SQL ${code(e.request.fixed)}`}`,
      `- **Scope:** ${e.scope.level}; ${e.scope.resources}${e.scope.accountWide ? '; the whole account, which the profile has to allow' : ''}${e.scope.everyResource ? '; for the pages, the profile has `"*"` for this kind, so the test account belongs to this project alone' : ''}. Input: ${e.scope.input.map(code).join(', ')}`,
      `- **Approval:** ${e.scope.approval === 'exact' ? 'a signed decision for this one read, and a grant for one use' : 'a grant for this operation and target'}`,
      `- **Permission:** "${e.permission.use}"${e.permission.accepted.length > 1 ? `. Also accepted: ${e.permission.accepted.filter((g) => g !== e.permission.use).map((g) => `"${g}"`).join(', ')}` : ''}`,
      `- **Expected:** ${e.expected.shape === 'list' ? 'a list' : 'one record'} at ${code(e.expected.at)}`,
      ...e.expected.fields.map((f) => `  - ${code(f.name)}: ${f.type}${f.required ? ', required' : ''}`),
      '- **Check:**', ...e.checks.map((c) => `  - ${c}`),
      `- **Redact:** stand-ins for ${e.redaction.replaced.map(code).join(', ') || 'nothing'}; only the type of ${e.redaction.typeOnly.map(code).join(', ') || 'nothing'}`,
      `- **Requests:** ${e.observations.map(({ steps: s }, i) => (s.length > 1 ? `two pages of ${s[0]?.pageSize}, then one of ${s[2]?.pageSize}` : i ? 'then one read with a profile that names one resource, as evidence of its own' : 'one read')).join('; ')}. ${e.budget.requests} for each caller, limit ${e.budget.limit}`,
      `- **Receipts:** ${e.callers.map(code).join(', ')}${e.audience === 'host' ? '. Each client is refused, with outcome `denied` and 0 requests' : ''}`,
      ...(e.open.length ? ['- **To confirm or correct:**', ...e.open.map((x) => `  - ${x}`)] : []), '',
    ]),
  ].join('\n');
}

export function approvalPage(entries: readonly Entry[], live: string): string {
  const all = batches(entries), total = (k: 'requests' | 'limit'): number => all.reduce((n, b) => n + b[k], 0);
  return [
    '# Approval packet for live reads', '', NOTE, '',
    `For the owner of the account. **Nothing is approved, and nothing here asks a tool to start.** ${live}`, '',
    `It is about version ${INTERFACE_VERSION} and the plan with the digest ${code(programmeDigest(entries))}. Another digest needs another approval.`, '',
    '## What you decide', '',
    '- [ ] An isolated test account without customer data or production traffic, and a second one that the token cannot open.',
    '- [ ] Who operates, and who checks the evidence. They are two people, and neither is a model.',
    '- [ ] The keys of owner, operator and validator in `contracts/qualification-trust.json`, in a reviewed commit.',
    `- [ ] The rate policy of the test host. Proposed: ${TRIAL_RATE.requestsPerWindow} requests in ${TRIAL_RATE.windowMs / 60_000} minutes, ${TRIAL_RATE.graphqlPerWindow} GraphQL queries among them, and ${TRIAL_RATE.requestsPerOperation} for one operation. Checks of the token count too.`,
    '- [ ] Which batches, on which day. Each approval lasts 24 hours at most and is signed separately.',
    '- [ ] Whether requests may cost something on the plan of the test account. The connector counts requests and does not know prices.',
    '- [ ] Whether text in the test account may be shown to a hosted model. Reads through Claude Code or Codex send it there. Without a yes, use only `code` and `local-model`.',
    '- [ ] For host-only batches: that trusted code may read security settings of the test account.', '',
    '## What stays forbidden', '',
    'Production accounts, tokens with a write permission, other operations than those in the batch, more requests than the limit, retries, and any evidence in Git. An approval for one batch says nothing about another.', '',
    '## Batches', '',
    'One batch needs one token with one read permission. Start with `client-account-settings-read`: it is one read of the account. Go on only after its evidence was accepted.', '',
    '`Requests` counts every caller. `Limit` goes into the approval as `maxRequests`.', '',
    '| Batch | Token permission | Operations | Requests | Limit |', '| --- | --- | --- | --- | --- |',
    ...all.map((b) => `| ${code(b.id)} | ${cell(b.permission)} | ${b.operations.map((o) => `[${o}](programme.md#${o.replaceAll('.', '')})`).join(', ')} | ${b.requests} | ${b.limit} |`),
    `| **All** | | ${entries.length} operations | ${total('requests')} | ${total('limit')} |`, '',
    'Each D1 read in an `exact` batch also needs its own signed decision for each caller.', '',
    '## How to approve', '',
    '1. Print the draft of a batch. `null` marks what only you can say, and a draft with `null` is refused:', '',
    '```bash', 'node packages/cloudflare-connector/tools/programme.ts approval client-account-settings-read', '```', '',
    '2. Do the same with `setup` instead of `approval` for the manifest of the token and the rate policy. Look up the token id at Cloudflare, and never enter the token itself. Sign the manifest with `signManifest`.',
    '3. Fill in the approval, and sign it with your own key and `signRecord` of `tools/qualification.ts`. Never give the key to an agent.',
    '4. Put the record into the ledger through a reviewed pull request, before the time that it names.', '',
    '## When to stop', '',
    'Stop the batch, revoke the grant and delete the token if any of these happens:', '',
    '- the audit log of the account shows anything but reads, or more requests than were counted',
    '- an answer contains something of another account (`RESPONSE_SCOPE`) or a credential (`RESPONSE_UNSAFE`)',
    '- a refused call sent a request',
    '- a client sees or calls a host-only operation', '',
    'Record a failure as a receipt too. A failed read that nobody records would make the ledger wrong.', '',
    '## What Cloudflare\'s document leaves open', '', 'The first read of each of these confirms or corrects it:', '',
    '| Operation | Open |', '| --- | --- |', ...entries.filter((e) => e.open.length).map((e) => `| ${e.operation} | ${cell(e.open.join('; '))} |`), '',
  ].join('\n');
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { readFileSync } = await import('node:fs');
  const { EXTRACT } = await import('./openapi.ts');
  const entries = programme(JSON.parse(readFileSync(EXTRACT, 'utf8')) as Extract), [what, id] = process.argv.slice(2);
  if (what === undefined) for (const b of batches(entries)) console.log(`${b.id}  ${b.operations.length} operations, limit ${b.limit}`);
  else if (what === 'approval' && batches(entries).some((b) => b.id === id)) console.log(JSON.stringify(approvalDraft(entries, String(id)), null, 2));
  else if (what === 'setup' && batches(entries).some((b) => b.id === id)) console.log(JSON.stringify(setupDraft(entries, String(id)), null, 2));
  else { console.error('usage: node packages/cloudflare-connector/tools/programme.ts [approval <batch> | setup <batch>]'); process.exitCode = 2; }
}
