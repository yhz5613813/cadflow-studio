import assert from 'node:assert/strict';
import test from 'node:test';
import { sizeText, stageRoom, initialLayout, setPanel, sourceLinkFor } from '../src/workbench-layout.js';

test('work starts on the model with the studio card open and no drawer', () => {
  assert.deepEqual(initialLayout, { card: true, drawer: null });
});

test('panel commands open one drawer at a time and never collapse the model', () => {
  const files = setPanel(initialLayout, 'files', true);
  assert.deepEqual(files, { card: true, drawer: 'files' });
  assert.deepEqual(setPanel(files, 'editor', true), { card: true, drawer: 'editor' });
  assert.equal(setPanel(files, 'editor', false), files);
  assert.deepEqual(setPanel(files, 'files', false), initialLayout);
  assert.deepEqual(setPanel(files, 'properties', false), { card: false, drawer: 'files' });
  assert.equal(setPanel(files, 'viewer', false), files);
});

test('sourceLinkFor reads only server-written provenance', () => {
  const files = ['builds/abc/out.step', 'builds/abc/studio-build-manifest.json', 'parametric/cylinder.py', 'parametric/exports/r1/cylinder.step', 'imports/x/a.step'];
  assert.deepEqual(sourceLinkFor('builds/abc/out.step', files), { kind: 'build', manifest: 'builds/abc/studio-build-manifest.json' });
  assert.deepEqual(sourceLinkFor('parametric/exports/r1/cylinder.step', files), { kind: 'parametric', source: 'parametric/cylinder.py' });
  assert.equal(sourceLinkFor('imports/x/a.step', files), null);
  assert.deepEqual(sourceLinkFor('parametric/exports/r2/plate.step', [...files, 'parametric/plate.py']), { kind: 'parametric', source: 'parametric/plate.py' });
  assert.equal(sourceLinkFor('parametric/exports/r2/plate.step', files), null);
  assert.equal(sourceLinkFor('builds/zzz/out.step', files), null);
  assert.equal(sourceLinkFor(undefined, files), null);
});

test('a drawer and the card share the canvas only when 320 px stay free between them', () => {
  assert.equal(stageRoom(1179), 'narrow');
  assert.equal(stageRoom(1180), 'medium');
  assert.equal(stageRoom(1420), 'wide');
});

test('a size measured on a curved preview mesh is rounded and marked as approximate', () => {
  assert.equal(sizeText([150, 104, 40.5]), '150 × 104 × 40.5 mm');
  assert.equal(sizeText([919.7407, 919.87, 1360.8688]), '约 920 × 920 × 1361 mm');
});
