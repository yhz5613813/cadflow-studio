import * as THREE from 'three';
import type { StepEvidence } from './step';

export type FaceRef = { mesh: number; face: number };

/** Draw a depth-tested face ID pass. Black geometry still occludes selectable faces. */
export function visibleRegion(renderer: THREE.WebGLRenderer, camera: THREE.Camera, meshes: THREE.Mesh[], box: THREE.Box2) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0);
  const ids: FaceRef[] = [];
  const material = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, toneMapped: false });
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const rect = renderer.domElement.getBoundingClientRect();
  const x = Math.max(0, Math.floor((box.min.x - rect.left) * size.x / rect.width));
  const y = Math.max(0, Math.floor((rect.bottom - box.max.y) * size.y / rect.height));
  const w = Math.min(size.x, Math.ceil((box.max.x - rect.left) * size.x / rect.width)) - x;
  const h = Math.min(size.y, Math.ceil((rect.bottom - box.min.y) * size.y / rect.height)) - y;
  if (w <= 0 || h <= 0) return [];
  const target = new THREE.WebGLRenderTarget(size.x, size.y);
  target.scissor.set(x, y, w, h);
  target.scissorTest = true;
  const previous = renderer.getRenderTarget();
  const geometries: THREE.BufferGeometry[] = [];
  try {
    meshes.forEach((m, mesh) => {
      if (!m.visible) return;
      const source = new THREE.BufferGeometry().setAttribute('position', m.geometry.getAttribute('position'));
      source.setIndex(m.geometry.index);
      const geometry = source.index ? source.toNonIndexed() : source;
      geometries.push(geometry);
      const colors = new Uint8Array(geometry.getAttribute('position').count * 3);
      const step = m.userData.step as StepEvidence | undefined;
      if (m.userData.packageMesh?.selectable !== false) step?.faces.forEach(({ first, last }, face) => {
        const id = ids.push({ mesh, face });
        for (let i = first * 9; i < (last + 1) * 9; i += 3) {
          colors[i] = id; colors[i + 1] = id >> 8; colors[i + 2] = id >> 16;
        }
      });
      geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3, true));
      const copy = new THREE.Mesh(geometry, material);
      copy.matrixAutoUpdate = false;
      copy.matrix.copy(m.matrixWorld);
      scene.add(copy);
    });
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    const pixels = new Uint8Array(w * h * 4);
    renderer.readRenderTargetPixels(target, x, y, w, h, pixels);
    const found = new Set<FaceRef>();
    for (let i = 0; i < pixels.length; i += 4) {
      const id = pixels[i] | pixels[i + 1] << 8 | pixels[i + 2] << 16;
      if (id) found.add(ids[id - 1]);
    }
    return [...found];
  } finally {
    renderer.setRenderTarget(previous);
    geometries.forEach(g => g.dispose());
    material.dispose();
    target.dispose();
  }
}
