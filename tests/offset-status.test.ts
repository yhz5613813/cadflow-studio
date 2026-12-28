import { test } from 'node:test';
import assert from 'node:assert/strict';
import { offsetStatus } from '../shared/offset-status';

test('offset status agrees with publication at the tolerance boundary', () => {
  assert.equal(offsetStatus(10.1, 10, 0.1), 'pass');
  assert.equal(offsetStatus(9.899, 10, 0.1), 'fail');
  assert.equal(offsetStatus(0, 0, 0), 'pass');
  assert.equal(offsetStatus(NaN, 0, 0), 'unknown');
  assert.equal(offsetStatus(4, 4, -1), 'unknown');
});
