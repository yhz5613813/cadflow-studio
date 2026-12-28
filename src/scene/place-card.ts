/** A box in canvas pixels from the top left. */
export type Area = { left: number; top: number; right: number; bottom: number };

const overlap = (a: Area, b: Area) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

/**
 * Top left corner for a card beside the place `at` it describes. It stays inside `area`, keeps clear of `obstacles`, covers as
 * little of the model as it can and then takes the position nearest to its place.
 */
export function placeCard(area: Area, { width, height, at }: { width: number; height: number; at?: { x: number; y: number } }, obstacles: Area[], model: Area): { x: number; y: number } {
  const step = 12, gap = 12, anchor = at ?? { x: model.right, y: model.top };
  let best = { x: area.left, y: area.top }, least = Infinity;
  for (let x = area.left; x <= Math.max(area.left, area.right - width); x += step) for (let y = area.top; y <= Math.max(area.top, area.bottom - height); y += step) {
    const box = { left: x - gap, top: y - gap, right: x + width + gap, bottom: y + height + gap };
    const blocked = obstacles.reduce((sum, other) => sum + overlap(box, other), 0);
    const cost = blocked * 100 + overlap(box, model) / (width * height) * 900 + Math.hypot(x + width / 2 - anchor.x, y + height / 2 - anchor.y);
    if (cost < least) { least = cost; best = { x, y }; }
  }
  return best;
}
