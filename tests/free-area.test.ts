import assert from 'node:assert/strict';
import test from 'node:test';
import { coveredArea } from '../src/scene/free-area';

type Card = { covers: string; box: [left: number, top: number, width: number, height: number]; studio?: boolean };
const rect = ([left, top, width, height]: Card['box']) => ({ left, top, width, height, right: left + width, bottom: top + height });
/** Only the DOM members `coveredArea` reads. */
function area(width: number, height: number, cards: Card[]) {
  const nodes = cards.map(card => ({ dataset: { covers: card.covers }, classList: { contains: () => !!card.studio }, getBoundingClientRect: () => rect(card.box) }));
  const host = { getBoundingClientRect: () => rect([0, 0, width, height]), closest: () => ({ querySelectorAll: () => nodes }) };
  return coveredArea(host as never);
}

test('analysis cards and the studio card leave the middle of a wide stage to the model', () => {
  const free = area(1400, 800, [{ covers: 'hud', box: [14, 68, 286, 250] }, { covers: 'right', studio: true, box: [1006, 14, 380, 660] }]);
  assert.deepEqual([free.left, free.right, free.top, free.bottom], [308, 402, 0, 0]);
  assert.equal(free.scale, 800 / 690);
});

test('on a narrow tall stage the model goes below the analysis cards', () => {
  const free = area(420, 800, [{ covers: 'hud', box: [14, 68, 286, 180] }]);
  assert.deepEqual([free.left, free.top], [0, 256]);
});

test('analysis cards above a bottom sheet keep both clear', () => {
  const free = area(420, 900, [{ covers: 'hud', box: [14, 60, 286, 100] }, { covers: 'right', studio: true, box: [14, 500, 392, 278] }]);
  assert.deepEqual([free.left, free.top, free.bottom], [0, 168, 408]);
});

test('an empty analysis column reserves nothing', () => {
  const free = area(1000, 800, [{ covers: 'hud', box: [14, 68, 286, 0] }]);
  assert.deepEqual([free.left, free.top], [0, 0]);
});
