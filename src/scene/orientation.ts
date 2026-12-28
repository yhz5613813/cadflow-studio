/** Z-up workbench views. Each vector points from the model centre to the eye. */
import { Quaternion, Vector3 } from 'three';
import { tr } from '../../shared/i18n';

const axes = [
  { view: 'right', sign: '+X', direction: [1, 0, 0], name: () => tr('右视图', 'Right view') },
  { view: 'left', sign: '−X', direction: [-1, 0, 0], name: () => tr('左视图', 'Left view') },
  { view: 'back', sign: '+Y', direction: [0, 1, 0], name: () => tr('后视图', 'Back view') },
  { view: 'front', sign: '−Y', direction: [0, -1, 0], name: () => tr('前视图', 'Front view') },
  { view: 'top', sign: '+Z', direction: [0, 0, 1], name: () => tr('俯视图', 'Top view') },
  { view: 'bottom', sign: '−Z', direction: [0, 0, -1], name: () => tr('仰视图', 'Bottom view') },
] as const;

/** Presets available from the viewport, independent of the remote command vocabulary. */
export type StandardView = typeof axes[number]['view'] | 'iso';

/** @param view Named camera position. @returns Unit offset from the target. */
export function viewDirection(view: StandardView) {
  if (view === 'iso') return new Vector3(1, -1, 1).normalize();
  return new Vector3(...axes.find(axis => axis.view === view)!.direction);
}

/** @param rotation Camera rotation in world space. @returns Whether the eye is on the +X, −Y, +Z diagonal. */
export function atIso(rotation: Quaternion) {
  return new Vector3(0, 0, 1).applyQuaternion(rotation).dot(viewDirection('iso')) > 1 - 1e-9;
}

/**
 * @param rotation Camera rotation in world space, independent of pan, zoom and view offset.
 * @returns Projected spokes and separated button centres in CSS pixels relative to the origin.
 */
export function projectAxes(rotation: Quaternion) {
  const inverse = rotation.clone().invert();
  const points = axes.map(axis => {
    const { x, y, z } = new Vector3(...axis.direction).applyQuaternion(inverse);
    const label = tr(`${axis.name()} · 从 ${axis.sign} 看向模型中心`, `${axis.name()} · Look from ${axis.sign} toward the model center`);
    return { ...axis, label, x: 42 * x, y: -42 * y, depth: z, left: 42 * x, top: -42 * y };
  });
  // End-on axes and diagonals can project two ends onto the same pixel.
  // Keep the spokes exact and displace only the two hit targets.
  for (const [i, a] of points.entries()) {
    for (const b of points.slice(i + 1)) {
      const dx = a.left - b.left, dy = a.top - b.top, distance = Math.hypot(dx, dy);
      if (distance >= 27) continue;
      const angle = distance < 0.1 ? Math.PI / 4 : Math.atan2(dy, dx);
      const shift = (27 - distance) / 2, x = Math.cos(angle) * shift, y = Math.sin(angle) * shift;
      a.left += x; a.top += y;
      b.left -= x; b.top -= y;
    }
  }
  return points;
}
