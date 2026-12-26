import type { GraphTemplate } from './catalog.ts';

export const GRAPHQL_PATH = '/client/v4/graphql';
const NAME = /^[A-Za-z][A-Za-z0-9]*$/;
const literal = (value: string | number): string => (typeof value === 'number' ? String(value) : JSON.stringify(value));
const operationName = (t: GraphTemplate): string => t.id.replaceAll('.', '_');

/**
 * The text of a query depends on its template only. Identifiers, times and limits are variables, so
 * nothing from a caller or a response can become part of the query.
 */
export function queryText(t: GraphTemplate): string {
  const groups = new Map<string, string[]>();
  for (const { select } of t.metrics) {
    const [group = '', field] = select.split('.');
    groups.set(group, [...(groups.get(group) ?? []), ...(field === undefined ? [] : [field])]);
  }
  if (t.sampleInterval) groups.set('avg', [...(groups.get('avg') ?? []), 'sampleInterval']);
  const dimensions = [t.bucket.field, t.field, ...t.labels.map((l) => l.dimension)];
  for (const name of [t.dataset, ...dimensions, ...groups.keys(), ...[...groups.values()].flat(), ...Object.keys(t.where)]) if (!NAME.test(name)) throw new TypeError('a template holds a malformed name');
  const selection = [...groups].map(([group, fields]) => (fields.length ? `${group} { ${fields.join(' ')} }` : group)).join(' ');
  const where = Object.entries(t.where).map(([field, value]) => `, ${field}: ${literal(value)}`).join('');
  const scope = t.parent === 'accounts' ? 'accounts(filter: { accountTag: $scope })' : 'zones(filter: { zoneTag: $scope })';
  return `query ${operationName(t)}($scope: string!, $resource: string!, $from: Time!, $to: Time!, $limit: uint64!) { viewer { ${scope} { `
    + `rows: ${t.dataset}(limit: $limit, filter: { ${t.field}: $resource, datetime_geq: $from, datetime_lt: $to${where} }, orderBy: [${dimensions.filter((d) => d !== t.field).map((d) => `${d}_ASC`).join(', ')}]) `
    + `{ dimensions { ${dimensions.join(' ')} } ${selection} } } } }`;
}

export function settingsText(t: GraphTemplate): string {
  const scope = t.parent === 'accounts' ? 'accounts(filter: { accountTag: $scope })' : 'zones(filter: { zoneTag: $scope })';
  return `query settings_${operationName(t)}($scope: string!) { viewer { ${scope} { settings { ${t.dataset} { enabled availableFields maxDuration maxPageSize notOlderThan } } } } }`;
}
