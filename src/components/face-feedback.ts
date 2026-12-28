import type { Face } from '../scene/changes';
import type { MeshInfo, Selection } from '../scene/renderer';
import type { ReviewAnchor } from '../../shared/types';
import { tr } from '../../shared/i18n';

/** Renderer marks use traversal order, which can differ from STEP importer indices. */
export function pickedFace(meshes: MeshInfo[], selection?: Selection | null) {
  if (!selection?.cadFace) return;
  const mesh = meshes.findIndex(row => row.id === selection.meshId);
  if (mesh >= 0) return { mesh, face: selection.cadFace.index };
}

type Address = Pick<Face, 'mesh' | 'face'>;
export const sameFace = (a: Address, b?: Address) => a.mesh === b?.mesh && a.face === b.face;
export const surfaceLegend = {
  plane: { get label() { return tr('平面', 'Plane'); }, color: '#2284da' },
  cylinder: { get label() { return tr('圆柱面', 'Cylinder'); }, color: '#149565' },
  free: { get label() { return tr('其他曲面', 'Other surface'); }, color: '#e26c27' },
};
export const pickedColor = '#364e60';

/** Only nodes referenced by surface triangles participate in the displayed range. */
export function surfaceExtrema(indices: number[], values: ArrayLike<number>) {
  let low = indices[0], high = low;
  for (const i of indices) {
    if (values[i] < values[low]) low = i;
    if (values[i] > values[high]) high = i;
  }
  return { low, high };
}

/** STEP picks on different triangles of one face share a review target. */
export function sameTarget(a: ReviewAnchor, b?: ReviewAnchor | null) {
  return !!b && a.file === b.file && a.sourceHash === b.sourceHash && a.profile === b.profile
    && a.meshKey === b.meshKey && a.kind === b.kind && a.nodeId === b.nodeId && a.definitionId === b.definitionId
    && a.faceIndex === b.faceIndex && (a.kind !== 'triangle' || a.triangleIndex === b.triangleIndex);
}
