import type { SecretStore } from '../security/credentials.ts';

/**
 * What each `SecretStore` must do, for a store of your own. Give it the name of a throwaway secret and
 * one that does not exist. It returns what is wrong, in words that never contain the secret.
 */
export async function vaultProblems(store: SecretStore, known: { ref: string; missing: string }): Promise<string[]> {
  const problems: string[] = [];
  const read = async (ref: string, signal = new AbortController().signal): Promise<{ value: string } | { error: string }> => {
    try { return { value: await store.read(ref, signal) }; } catch (e) { return { error: `${String(e)} ${String((e as Error | null)?.stack)} ${JSON.stringify(e)} ${String((e as Error | null)?.cause)}` }; }
  };
  const good = await read(known.ref);
  const secret = 'value' in good ? good.value : null;
  if (secret === null) problems.push('the known secret was not returned');
  else if (!/^[\x21-\x7e]{20,4096}$/.test(secret)) problems.push('the value is not a token on one line');
  const refused = async (ref: string, what: string, signal?: AbortSignal): Promise<void> => {
    const r = await read(ref, signal);
    if ('value' in r) problems.push(`${what} gives a value instead of an error`);
    else if (secret && r.error.includes(secret)) problems.push(`the error for ${what} repeats a secret`);
  };
  await refused(known.missing, 'a missing secret');
  for (const ref of ['', '../x', '-w', '$(id)', `${known.ref}\n`, `${known.ref};x`]) await refused(ref, `the unsafe name ${JSON.stringify(ref)}`);
  await refused(known.ref, 'an ended call', AbortSignal.abort());
  return problems;
}
