import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindingCases } from './claim-bindings.ts';

for (const fixture of bindingCases) test(`claim bindings: ${fixture.id}`, () => assert.equal(fixture.run(), fixture.expected));
