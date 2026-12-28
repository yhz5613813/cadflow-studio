import * as THREE from 'three';

/** Surface of a solid in metres: triangles index `points`, and `surface_ids[i]` is the CAD face of triangle i. */
export type SolidSurface = { points: number[][]; triangles: number[][]; surface_ids: number[]; displacements?: number[][]; fields?: Record<string, number[]> };
export type FieldScale = { values: number[]; maximum: number; label: string };

/** Banded rainbow from blue (0) to dark red (1), the same stops as `.stage-scale` in studio.css. */
export function fieldColor(fraction: number, target = new THREE.Color()) {
  const bands = 18, t = Math.min(bands - 1, Math.floor(Math.max(0, Math.min(1, fraction)) * bands)) / (bands - 1);
  const channel = (center: number) => Math.max(0, Math.min(1, 1.5 - Math.abs(4 * t - center)));
  return target.setRGB(channel(3), channel(2), channel(1), THREE.SRGBColorSpace);
}

/** Field mesh in metres. `paint` recolours faces in place, so picking a face keeps the camera and the geometry. */
export function solidField(surface: SolidSurface, scale?: FieldScale, factor = 0) {
  const positions: number[] = [], offsets = factor ? surface.displacements : undefined;
  for (const triangle of surface.triangles) for (const n of triangle) positions.push(...surface.points[n].map((v, axis) => v + (offsets ? factor * offsets[n][axis] : 0)));
  const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  const color = new THREE.Color(), base = new THREE.Color('#c9cbc8'), colors = new Float32Array(positions.length);
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const paint = (faceColor?: (face: number) => string | undefined) => {
    let at = 0;
    surface.triangles.forEach((triangle, i) => {
      const own = faceColor?.(surface.surface_ids[i]);
      for (const n of triangle) {
        if (scale) fieldColor(Math.abs(scale.values[n]) / (scale.maximum || 1), color); else color.copy(own ? new THREE.Color(own) : base);
        color.toArray(colors, at); at += 3;
      }
    });
    geometry.attributes.color.needsUpdate = true;
  };
  paint();
  const material = scale ? new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, toneMapped: false }) : new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide, metalness: 0.1, roughness: 0.6 });
  const mesh = new THREE.Mesh(geometry, material), group = new THREE.Group();
  mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 30), new THREE.LineBasicMaterial({ color: '#24313b', transparent: true, opacity: 0.45 })));
  group.add(mesh);
  return { group, mesh, paint, faceOf: (triangle: number) => surface.surface_ids[triangle] };
}
