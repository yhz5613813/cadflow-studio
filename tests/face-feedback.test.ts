import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReviewAnchor } from '../shared/types';
import { StageScale } from '../src/components/Stage';
import { pickedFace, sameFace, sameTarget, surfaceExtrema } from '../src/components/face-feedback';
import { fieldColor } from '../src/scene/solid-field';
import { faceForTriangle } from '../src/scene/step';

test('mark address follows traversal order even when STEP mesh numbers differ', () => {
  const cadFace = faceForTriangle({ meshIndex: 9, sourceHash: 'a', importer: 'occt-import-js@0.0.23', units: 'mm', quality: 'fine', faces: [{ first: 0, last: 4 }] }, 3);
  const meshes = ['a', 'b'].map(id => ({ id, name: id, triangles: 5, visible: true }));
  const selection = { meshId: 'b', name: 'b', triangles: 5, bounds: [], cadFace };
  assert.ok(sameFace({ mesh: 1, face: 0 }, pickedFace(meshes, selection)));
  assert.equal(pickedFace([], selection), undefined);
  assert.equal(pickedFace(meshes, { ...selection, cadFace: undefined }), undefined);
});

test('annotations follow a STEP face across triangles but never across revisions or profiles', () => {
  const a: ReviewAnchor = { file: 'a.step', meshKey: 'mesh/0', name: 'a', sourceHash: 'sha256:1', profile: 'standard', bounds: [], kind: 'step-face', faceIndex: 0, triangleIndex: 0 };
  assert.ok(sameTarget(a, { ...a, triangleIndex: 5 }));
  for (const delta of [{ sourceHash: 'sha256:2' }, { profile: 'draft' }, { meshKey: 'mesh/1' }, { faceIndex: 1 }, { file: 'b.step' }]) assert.equal(sameTarget(a, { ...a, ...delta }), false);
  assert.equal(sameTarget({ ...a, kind: 'triangle' }, { ...a, kind: 'triangle', triangleIndex: 1 }), false);
});

test('surface extrema exclude interior nodes and preserve negative temperatures', () => {
  assert.deepEqual(surfaceExtrema([3, 1, 2], new Float32Array([120, -5, 0, 12])), { low: 1, high: 3 });
  assert.deepEqual(surfaceExtrema([2, 1, 0], [1, 1, 1]), { low: 2, high: 2 });
});

test('legend matches the solver display palette in order', () => {
  const html = renderToStaticMarkup(createElement(StageScale, { low: '-5 °C', high: '12 °C' }));
  assert.deepEqual(html.match(/#[0-9a-f]{6}/g), Array.from({ length: 18 }, (_, i) => '#' + fieldColor((i + .5) / 18).getHexString()));
});
