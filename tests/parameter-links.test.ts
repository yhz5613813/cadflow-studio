import test from 'node:test';
import assert from 'node:assert/strict';
import { parameterLinks } from '../shared/parameter-links.js';
import { linkDimension } from '../src/scene/measurements.js';

const width = 'W = 24 # ui: slider(10, 120, unit="mm", label="槽宽")';
const params = { source: 'body.py', name: '尺寸', line: 1, kind: 'params', parameters: [width], inputs: [] };
const slot = { ...params, kind: 'feature', name: '切槽', line: 4, parameters: [], inputs: ['W','W'] };

test('links follow source and quantity across target edits, never the scalar alone', () => {
  const links = parameterLinks([slot, params, { ...slot, source: 'other.py' }, { ...slot, name: '倒角', line: 9 }]);
  const link = linkDimension('槽宽 2.6 cm ± 0.1 mm', links)!;
  assert.equal(link.target, 26);
  assert.equal(link.tolerance, 0.1);
  assert.equal(link.parameter.value, 24);
  assert.deepEqual(link.parameter.features, [{ name: '切槽', line: 4 }, { name: '倒角', line: 9 }]);
  assert.equal(linkDimension('槽宽 24 mm', links)?.parameter, link.parameter);
  assert.equal(linkDimension('槽长 24 mm', links), undefined);
  assert.equal(linkDimension('槽宽 24 mm', parameterLinks([slot])), undefined);
});

test('ambiguous, computed, approximate and incompatible quantities are left unlinked', () => {
  const links = parameterLinks([params, { ...params, source: 'second.py' }]);
  assert.equal(linkDimension('槽宽 24 mm', links), undefined);
  for (const parameters of [[width, 'W = X / 2'], [width, width], ['W = 24 # 槽宽'], [width.replace('mm','个')]]) {
    assert.equal(linkDimension('槽宽 24 mm', parameterLinks([{ ...params, parameters }])), undefined);
  }
  assert.equal(linkDimension('槽宽约 24 mm', parameterLinks([params])), undefined);
  const count = parameterLinks([{ ...params, parameters: [width.replace('mm','个').replace('槽宽','槽数量')] }]);
  assert.equal(linkDimension('槽数量 24 个', count)?.property, 'count');
});

test('unit captions in archived scripts are explicit, conflicting units stay unlinked', () => {
  for (const label of ['槽宽 mm', '槽宽（毫米）', '槽宽 (mm)']) {
    const declaration = width.replace('槽宽', label);
    for (const line of [declaration, declaration.replace('unit="mm", ', '')]) {
      assert.equal(linkDimension('槽宽 24 mm', parameterLinks([{ ...params, parameters: [line] }]))?.parameter.name, 'W');
    }
    assert.equal(linkDimension('槽宽 24 mm', parameterLinks([{ ...params, parameters: [declaration.replace('unit="mm"', 'unit="cm"')] }])), undefined);
  }
});
