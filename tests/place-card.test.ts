import test from 'node:test';
import assert from 'node:assert/strict';
import { placeCard, type Area } from '../src/scene/place-card';

const area: Area = { left: 14, top: 14, right: 800, bottom: 700 }, model: Area = { left: 250, top: 250, right: 550, bottom: 450 }, size = { width: 200, height: 120 };
const box = (at: { x: number; y: number }, obstacles: Area[] = []) => { const { x, y } = placeCard(area, { ...size, at }, obstacles, model); return { left: x, top: y, right: x + size.width, bottom: y + size.height }; };
const apart = (a: Area, b: Area) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;

test('a card stands beside the model near what it describes', () => {
  const right = box({ x: 540, y: 350 }), left = box({ x: 260, y: 350 });
  for (const placed of [left, right]) assert.ok(apart(placed, model) && placed.left >= area.left && placed.right <= area.right && placed.bottom <= area.bottom);
  assert.ok(right.left > left.left);
});

test('a card keeps clear of panels', () => {
  const panels: Area[] = [{ left: 560, top: 0, right: 800, bottom: 420 }, { left: 0, top: 0, right: 180, bottom: 60 }], placed = box({ x: 540, y: 300 }, panels);
  for (const panel of panels) assert.ok(apart(placed, panel));
});

test('a card larger than the free area starts at its corner', () => {
  assert.deepEqual(placeCard({ left: 14, top: 14, right: 100, bottom: 80 }, { width: 232, height: 150 }, [], model), { x: 14, y: 14 });
});
