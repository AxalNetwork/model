export const NODE_MINIMUMS = ['22.24.0', '24.24.0'] as const;
export const NPM_MINIMUM = '10.9.0';
export const NODE_ENGINE = NODE_MINIMUMS.map(version => `>=${version} <${Number(version.split('.')[0]) + 1}`).join(' || ');

/** Parse complete stable versions only. No package is needed on an uninstalled checkout. */
export function versionParts(version: string): number[] | null {
  if (!/^v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$(?![\s\S])/.test(version)) return null;
  const parts = version.replace(/^v/, '').split('.').map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

function atLeast(actual: number[], minimum: string): boolean {
  const required = versionParts(minimum)!;
  const difference = actual.map((part, i) => part - required[i]!).find(delta => delta !== 0);
  return difference === undefined || difference > 0;
}

export function supportedNode(version: string): boolean {
  const parts = versionParts(version);
  return parts !== null && NODE_MINIMUMS.some(minimum => parts[0] === versionParts(minimum)![0] && atLeast(parts, minimum));
}

export function supportedNpm(version: string | null): boolean {
  const parts = version === null ? null : versionParts(version);
  return parts !== null && atLeast(parts, NPM_MINIMUM);
}
