/** The offline test kit of the package. It holds synthetic data only and reaches no network. */
export { sampleInput } from './cases.ts';
export { buildAccount, json, MockCloudflare, type Account, type Fault, type Sent } from './mock-cloudflare.ts';
export { behaviour, entriesOf, openQuota, policiesFor, profileOf, READ_GROUPS, SyntheticAuthorization, SyntheticCredentials, syntheticHost, syntheticRendering, targetOf } from './portable.ts';
export { vaultProblems } from './vault-contract.ts';
