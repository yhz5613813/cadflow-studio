import test from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { fitBox } from '../src/scene/renderer';

test('fit uses the visible width for a long shaft and preserves clearance at its near end', () => {
  const shaft = new Vector3(400, 20, 20), front = new Vector3(0, -1, 0);
  assert.equal(fitBox(shaft, front, 2, 1, true), 125);
  assert.equal(fitBox(shaft, front, 1, 1, true), 250);
  const perspective = fitBox(shaft, front, 2, 1, false);
  assert.ok(Math.abs(200 / ((perspective - 10) * Math.tan(17 * Math.PI / 180) * 2) - .8) < 1e-6);
});
