/** Writes the fixture digests. The review of the resulting diff is the approval. */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURE_ROOT, fixtureIds, loadFixture } from './fixtures.ts';

const digests = Object.fromEntries(fixtureIds().map((id) => [id, loadFixture(id).subject]));
writeFileSync(join(FIXTURE_ROOT, 'approved.json'), `${JSON.stringify(digests, null, 2)}\n`);
console.log(`${Object.keys(digests).length} fixtures`);
