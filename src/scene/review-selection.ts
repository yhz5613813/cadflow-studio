import * as THREE from 'three';
import type { ReviewAnchor } from '../../shared/types';
import type { StepEvidence } from './step';
import { tr } from '../../shared/i18n';
export type PreviewIdentity = { sourceHash: string; profile: string };
export type PreviewState = { url?: string; status: 'loading' | 'ready' | 'error'; identity?: PreviewIdentity; error?: string };
export function resolveReview(meshes: THREE.Mesh[], identity: PreviewIdentity | undefined, anchor: ReviewAnchor) {
  if (!identity || identity.sourceHash !== anchor.sourceHash) throw new Error(tr('模型内容已变化；保留原批注，请重新选择后创建新的批注', 'The model has changed; the original note is kept. Select again to create a new note'));
  if (identity.profile !== anchor.profile) throw new Error(tr('预览版本或 STEP 精度不同，请恢复原预览设置后定位', 'Preview version or STEP quality differs. Restore the original preview settings to locate it'));
  const mesh = meshes.find(m => m.userData.reviewKey === anchor.meshKey);
  if (!mesh || (anchor.nodeId && mesh.userData.packageMesh?.nodeId !== anchor.nodeId) || (anchor.definitionId && mesh.userData.packageMesh?.definitionId !== anchor.definitionId)) throw new Error(tr('原几何选择已无法匹配', 'The original geometry selection no longer matches'));
  if (mesh.userData.packageMesh?.selectable === false) throw new Error(tr('此场景节点不允许选择', 'This scene node cannot be selected'));
  let triangle: number | undefined;
  if (anchor.kind === 'triangle') {
    triangle = anchor.triangleIndex;
    const count = (mesh.geometry.index?.count || mesh.geometry.attributes.position?.count || 0) / 3;
    if (!Number.isSafeInteger(triangle) || triangle! < 0 || triangle! >= count) throw new Error(tr('原三角面已无法匹配', 'The original triangle no longer matches'));
  }
  if (anchor.kind === 'step-face') {
    const evidence = mesh.userData.step as StepEvidence | undefined, face = evidence?.faces[anchor.faceIndex!];
    if (!Number.isSafeInteger(anchor.faceIndex) || !face || face.last < face.first || `sha256:${evidence?.sourceHash}` !== anchor.sourceHash) throw new Error(tr('原 STEP 面已无法匹配', 'The original STEP face no longer matches'));
    triangle = face.first;
  }
  return { mesh, triangle };
}
