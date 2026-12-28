import { useSyncExternalStore } from 'react';

/** Triangle mesh of one part; `faces` are its CAD faces as triangle ranges, in the importer's order. */
export type MorphShape = { positions: ArrayLike<number>; index: ArrayLike<number> | null; faces?: readonly { first: number; last: number }[] };

/**
 * Where each vertex of `after` starts so that it grows out of `before`. CAD faces are matched by order, which a rebuild
 * of the same program keeps; a face with another tessellation is stretched between the bounds of both versions.
 */
export function morphStarts(before: MorphShape, after: MorphShape): Float32Array {
  const starts = Float32Array.from(after.positions);
  const whole = (shape: MorphShape) => [{ first: 0, last: (shape.index?.length ?? shape.positions.length / 3) / 3 - 1 }];
  const matched = before.faces && after.faces && before.faces.length === after.faces.length;
  const old = matched ? before.faces! : whole(before), next = matched ? after.faces! : whole(after);
  const vertices = (shape: MorphShape, face: { first: number; last: number }) => {
    const found = new Set<number>();
    for (let corner = face.first * 3; corner < (face.last + 1) * 3; corner++) found.add(shape.index ? shape.index[corner] : corner);
    return [...found].sort((a, b) => a - b);
  };
  const range = (shape: MorphShape, ids: number[], axis: number) => {
    let low = Infinity, high = -Infinity;
    for (const id of ids) { const v = shape.positions[id * 3 + axis]; low = Math.min(low, v); high = Math.max(high, v); }
    return [low, high];
  };
  // Vertices of an exactly matched face rank first, then those of smaller faces.
  const rank = new Float64Array(starts.length / 3).fill(Infinity);
  next.forEach((face, i) => {
    const from = vertices(before, old[i]), to = vertices(after, face);
    if (!from.length || !to.length) return;
    if (from.length === to.length) {
      to.forEach((id, k) => { rank[id] = -1; for (let axis = 0; axis < 3; axis++) starts[id * 3 + axis] = before.positions[from[k] * 3 + axis]; });
      return;
    }
    let size = 0;
    for (let axis = 0; axis < 3; axis++) {
      const [a, b] = range(before, from, axis), [c, d] = range(after, to, axis);
      size += (d - c) ** 2;
      for (const id of to) starts[id * 3 + axis] = d - c < 1e-9 ? a : a + (after.positions[id * 3 + axis] - c) / (d - c) * (b - a);
    }
    for (const id of to) rank[id] = Math.min(rank[id], size);
  });
  // Faces meet at duplicate vertices; each group starts where its best-matched member does, so seams stay closed and the rim of a hole in a plate follows the hole's wall.
  const best = new Map<string, number>(), key = (id: number) => `${after.positions[id * 3]},${after.positions[id * 3 + 1]},${after.positions[id * 3 + 2]}`;
  for (let id = 0; id < rank.length; id++) { const k = key(id), b = best.get(k); if (b === undefined || rank[id] < rank[b]) best.set(k, id); }
  for (let id = 0; id < rank.length; id++) { const b = best.get(key(id))!; if (b !== id) starts.copyWithin(id * 3, b * 3, b * 3 + 3); }
  return starts;
}

/** Volume enclosed by a closed mesh; tells whether a construction step added or removed material. */
export function enclosedVolume({ positions: p, index }: MorphShape): number {
  let sum = 0;
  for (let i = 0; i < (index?.length ?? p.length / 3); i += 3) {
    const [a, b, c] = [i, i + 1, i + 2].map(corner => (index ? index[corner] : corner) * 3);
    sum += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) + p[a + 1] * (p[b + 2] * p[c] - p[b] * p[c + 2]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  return Math.abs(sum) / 6;
}

/** Progress of the shape change on screen, shared by the sliders, the dimensions and the progress pill so they all move together. */
let current: number | null = null;
const listeners = new Set<() => void>();
export function reportMorph(progress: number | null) { current = progress; listeners.forEach(notify => notify()); }
const subscribe = (notify: () => void) => { listeners.add(notify); return () => { listeners.delete(notify); }; };
/** From 0 to 1 while a new version replaces the old one, otherwise null. */
export const useMorph = () => useSyncExternalStore(subscribe, () => current);
export const useMorphing = () => useSyncExternalStore(subscribe, () => current !== null);
