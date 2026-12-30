import { compareMatchers } from './fixtures.ts';

/** Only the scores of deterministic fictional examples go to standard output. */
console.log(JSON.stringify(await compareMatchers(), null, 2));
