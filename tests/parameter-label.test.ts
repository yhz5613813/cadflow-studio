import assert from 'node:assert/strict';
import test from 'node:test';
import { lang, setLangResolver } from '../shared/i18n.js';
import { hasParameterLabelCollision, parameterLabel } from '../shared/parameter-label.js';
import { parameterLabel as componentLabel } from '../src/components/parameter-label.js';

test('source label collisions consider both fallback languages regardless of the current locale', t => {
  const original = lang();
  t.after(() => setLangResolver(() => original));
  const parameters = [{ name: 'drain', label: '孔径' }, { name: 'HOLE_DIAMETER' }] as const;
  assert.equal(componentLabel, parameterLabel);
  for (const locale of ['zh', 'en'] as const) {
    setLangResolver(() => locale);
    assert.equal(parameterLabel(parameters[0]), '孔径');
    assert.equal(componentLabel(parameters[1]), locale === 'zh' ? '孔径' : 'Hole diameter');
    for (const label of ['孔径', 'Hole diameter']) assert.equal(hasParameterLabelCollision(parameters, 'drain', label), true);
    assert.equal(hasParameterLabelCollision(parameters, 'HOLE_DIAMETER', '孔径'), false);
    assert.equal(hasParameterLabelCollision(parameters, 'drain', 'HOLE_DIAMETER'), false);
  }
});

test('only other fallback captions count, with exact case and underscore replacement', () => {
  const parameters = [{ name: 'a', label: 'Vent gap' }, { name: 'Vent_gap', label: 'Vent_gap' }];
  assert.equal(hasParameterLabelCollision(parameters, 'a', 'Vent gap'), true);
  assert.equal(hasParameterLabelCollision(parameters, 'a', 'vent gap'), false);
  assert.equal(hasParameterLabelCollision(parameters, 'a', 'Vent gap '), false);
  parameters[1].label = 'Vent gap';
  assert.equal(hasParameterLabelCollision(parameters, 'a', 'Vent gap'), false);
  parameters[1].label = 'Separate control';
  assert.equal(hasParameterLabelCollision(parameters, 'a', 'Vent gap'), false);
});
