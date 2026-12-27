import { AxalError } from '../contracts.ts';
import { RESOURCE_KINDS, type Grant, type HostSession, type ResourceKind } from './port.ts';

const HEX32 = /^[0-9a-f]{32}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TAGS: Record<ResourceKind, RegExp> = {
  account: HEX32, zone: HEX32, queue: HEX32, kv: HEX32, d1: UUID,
  worker: /^[a-z0-9_-]{1,63}$/, ai_gateway: /^[a-z0-9_-]{1,64}$/, workflow: /^[a-zA-Z0-9_][a-zA-Z0-9-_]{0,63}$/,
  // Metrics name a bucket of a jurisdiction `eu_bucket`. A bucket name itself has no underscore, so the two never meet.
  r2: /^(?:(?:eu|us|fedramp|fedramp-high)_)?[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/,
  hostname: /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/,
};
const ALIAS = /^[a-z][a-z0-9-]{1,62}$/;

/** What may leave the module: the alias and its context, without the identifier. */
export type ResourceRef = Pick<Grant, 'alias' | 'kind' | 'environment' | 'account'>;
export const refOf = ({ alias, kind, environment, account }: Grant): ResourceRef => ({ alias, kind, environment, account });

/** The grants of one session, checked once. An unknown alias and one outside the scope give the same answer. */
export class Scope {
  readonly project: string;
  readonly #session: HostSession;
  readonly #byAlias = new Map<string, Grant>();
  readonly #byTag = new Map<string, Grant>();
  constructor(session: HostSession) {
    this.#session = session;
    this.project = session.project;
    for (const grant of session.grants()) {
      const bad = (why: string): never => { throw new AxalError('SCOPE_INVALID', `the grant ${JSON.stringify(String(grant.alias)).slice(0, 70)} ${why}`); };
      if (!ALIAS.test(grant.alias)) bad('has a malformed alias');
      if (!RESOURCE_KINDS.includes(grant.kind) || !TAGS[grant.kind].test(grant.tag)) bad('has a malformed identifier');
      if (grant.buildTag !== undefined && (grant.kind !== 'worker' || !HEX32.test(grant.buildTag))) bad('has a malformed build identifier');
      if (grant.tag.length >= 32 && grant.alias.includes(grant.tag)) bad('repeats its identifier in the alias');
      if (this.#byAlias.has(grant.alias)) bad('is listed twice');
      // One resource under two aliases would be counted twice.
      if (this.#byTag.has(key(grant))) bad('names a resource that another alias already names');
      this.#byAlias.set(grant.alias, { ...grant });
      this.#byTag.set(key(grant), { ...grant });
    }
    for (const grant of this.#byAlias.values()) {
      const owner = this.#byAlias.get(grant.account);
      if (owner?.kind !== 'account' || (grant.kind === 'account' && grant.account !== grant.alias)) throw new AxalError('SCOPE_INVALID', `the grant ${grant.alias} does not name its account`);
      const zone = grant.zone === undefined ? null : this.#byAlias.get(grant.zone);
      if (grant.kind === 'hostname' ? zone?.kind !== 'zone' || zone.account !== grant.account : grant.zone !== undefined) throw new AxalError('SCOPE_INVALID', `the grant ${grant.alias} does not name its zone`);
    }
  }
  /** Asked before every request. An error counts as no. */
  assertCurrent(): void {
    let current = false;
    try { current = this.#session.isCurrent() === true; } catch { /* stays false */ }
    if (!current) throw new AxalError('SCOPE_REVOKED', 'the host session has ended');
  }
  resolve(alias: string, kind: ResourceKind): Grant {
    this.assertCurrent();
    const grant = this.#byAlias.get(alias);
    if (!grant || grant.kind !== kind) throw new AxalError('SCOPE_DENIED', `no ${kind} with this alias is in scope`);
    return grant;
  }
  account(grant: Grant): Grant { return this.resolve(grant.account, 'account'); }
  /** Finds the alias of an identifier that a response names. Null means it is not ours to report. */
  find(kind: ResourceKind, account: string, tag: string): Grant | null { return this.#byTag.get(`${kind}/${account}/${tag}`) ?? null; }
  list(kind?: ResourceKind): ResourceRef[] { return [...this.#byAlias.values()].filter((g) => kind === undefined || g.kind === kind).map(refOf); }
}
const key = (g: Grant): string => `${g.kind}/${g.account}/${g.tag}`;
