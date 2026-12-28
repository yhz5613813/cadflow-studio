import assert from 'node:assert/strict';
import test from 'node:test';
import { initialView, type ViewMemory } from '../src/scene/initial-view.js';
import type { Stance } from '../src/scene/renderer.js';

const stance: Stance = { direction: [1, 0, 0], pan: [0, .2, 0], zoom: 1.5 };
test('the first model grows with or without a camera saved by a previous workbench', () => {
  const store: ViewMemory = { parts: new Map(), restored: { part: 'a', stance } };
  assert.deepEqual(initialView({ store, part: 'a' }, false), { grow: true, stance });
  assert.deepEqual(initialView({ store, part: 'b' }, false), { grow: true, stance: undefined });
});
test('switching back restores the latest camera without replaying, rebuilds and comparison stay independent', () => {
  const latest = { ...stance, zoom: 2 };
  const store: ViewMemory = { parts: new Map([['a', latest]]), restored: { part: 'a', stance } };
  assert.deepEqual(initialView({ store, part: 'a' }, false), { grow: false, stance: latest });
  assert.deepEqual(initialView({ store, part: 'a' }, true), { grow: false, stance: undefined });
  assert.deepEqual(initialView(undefined, false), { grow: false, stance: undefined });
});
