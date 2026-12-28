import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Artifact } from '../shared/types';
import { choosePreview } from '../src/scene/preview-file';
const file = (path: string): Artifact => ({path, name: path.split('/').pop()!, kind:'model', category:'cad', detail:'', size:1, modified:1});
test('default STL opens CAD faces from the same export',()=>{
  const stl=file('exports/new/cylinder.stl'), step=file('exports/new/cylinder.step');
  assert.equal(choosePreview([stl,step]), step);
});
test('never replaces a new STL with an older CAD export',()=>{
  const stl=file('exports/new/cylinder.stl'), old=file('exports/old/cylinder.step');
  assert.equal(choosePreview([stl,old]),stl);
});
test('an assembly-only part opens its components without overriding an editable model', () => {
  const assembly = file('assembly.json'), model = file('shaft.step');
  assert.equal(choosePreview([assembly]), assembly);
  assert.equal(choosePreview([assembly, model]), model);
});
test('preserves assembly previews and standalone meshes',()=>{
  const assembly=file('assembly.scadpkg'), step=file('part.step');
  assert.equal(choosePreview([assembly,step]),assembly);
  const mesh=file('imported.stl');assert.equal(choosePreview([mesh]),mesh);
  assert.equal(choosePreview([]),undefined);
});

test('analysis snapshots never become the default model', () => {
  const snapshot = file('structural/new-analysis/source.step');
  const imported = file('imports/part.step');
  assert.equal(choosePreview([snapshot, imported]), imported);
  assert.equal(choosePreview([snapshot]), undefined);
});

test('CAD inspection snapshots and material differences do not replace the editable default design', () => {
  const snapshot = file('studio/cad-inspections/run/source.step');
  const difference = file('studio/cad-inspections/run/excess_material.step');
  const design = file('imports/design.step');
  assert.equal(choosePreview([difference, snapshot, design]), design);
  assert.equal(choosePreview([difference, snapshot]), undefined);
});

test('saving an export does not replace the editable model on reopen', () => {
  const copy = file('exports/step/latest/design.step'), live = file('design.scadpkg');
  assert.equal(choosePreview([copy, live]), live);
  assert.equal(choosePreview([copy]), copy);
});

test('a notebook defaults to the matching measurable publication only', () => {
  const scene = file('fixture.scadpkg'), step = file('fixture.step');
  assert.equal(choosePreview([scene, step]), step);
  assert.equal(choosePreview([scene, file('other.step'), file('exports/fixture.step')]), scene);
});
