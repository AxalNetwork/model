import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measure } from './mixed-format-benchmark.ts';

test('mixed-format development replay distinguishes exact citations, typed cells and unsupported values', () => {
  const current = measure('current'), structured = measure('structured');
  assert.equal(current.fixtureDigest, 'sha256:868187619c9141afbd07a7959d1cd38b775046cc1d33eed3dfa6232d07d632d6');
  assert.equal(structured.fixtureDigest, current.fixtureDigest);
  assert.equal(structured.inputs, 8);
  assert.deepEqual([current.completeness, structured.completeness, current.citationAccuracy, structured.citationAccuracy], Array.from({ length: 4 }, () => ({ numerator: 752, denominator: 752 })));
  assert.deepEqual([current.precision, structured.precision], [{ numerator: 752, denominator: 753 }, { numerator: 752, denominator: 752 }]);
  assert.deepEqual([current.falseSupport, structured.falseSupport], [1, 0]);
  assert.equal(current.cells, 'not_run_no_cell_contract');
  assert.deepEqual(structured.cells, { numerator: 600, denominator: 600 });
  assert.equal(structured.qualification, 'synthetic_development_only');
});
