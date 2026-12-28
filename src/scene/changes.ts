import type { ParameterEdit } from '../../shared/source-parameters';
import type { StepFace } from './step';

type Vec = [number, number, number];
/** The surface a CAD face lies on, read from its tessellation, whose vertices lie on the surface; trimming does not change it. */
export type Surface =
  | { kind: 'plane'; normal: Vec; offset: number }
  | { kind: 'cylinder'; axis: Vec; point: Vec; radius: number; inward: boolean; center: Vec; partial?: boolean; sweep?: number }
  | { kind: 'free'; low: Vec; high: Vec };
/** One CAD face of a loaded model: its mesh, its index in that mesh and its surface. */
export type Face = { mesh: number; face: number; surface: Surface; low: Vec; high: Vec };
export type FaceMesh = { positions: ArrayLike<number>; normals: ArrayLike<number>; index: ArrayLike<number>; faces: readonly StepFace[] };

const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const along = (a: Vec, b: Vec, t: number): Vec => [a[0] + b[0] * t, a[1] + b[1] * t, a[2] + b[2] * t];
const cross = (a: Vec, b: Vec): Vec => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const length = (a: Vec) => Math.sqrt(dot(a, a));
const unit = (a: Vec): Vec => { const n = length(a) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };
const near = (a: Vec, b: Vec, tolerance: number) => length(sub(a, b)) <= tolerance;
const at = (array: ArrayLike<number>, vertex: number): Vec => [array[vertex * 3], array[vertex * 3 + 1], array[vertex * 3 + 2]];

// A full turn need not have diametrically opposite vertices. Project each
// triangle onto the circle and check that its angular intervals cover it.
function angularCoverage(angles: number[], corners: number[]) {
  const turn = 2 * Math.PI, intervals: [number, number][] = [];
  for (let i = 0; i < corners.length; i += 3) {
    const a = angles[corners[i]], b = angles[corners[i+1]], c = angles[corners[i+2]];
    const lo = Math.min(a,b,c), hi = Math.max(a,b,c);
    if (hi-lo <= Math.PI) intervals.push([lo,hi]);
    else {
      const mid = a+b+c-lo-hi;
      intervals.push([0,mid <= Math.PI ? mid : lo],[mid > Math.PI ? mid : hi,turn]);
    }
  }
  let end = 0, covered = 0;
  for (const [lo,hi] of intervals.sort((a,b) => a[0]-b[0])) {
    covered += Math.max(0, hi - Math.max(lo, end));
    end = Math.max(end,hi);
  }
  return covered;
}

function surfaceOf(points: Vec[], normals: Vec[], low: Vec, high: Vec, tolerance: number, corners: number[]): Surface {
  const first = normals[0], origin = points[0];
  const offset = dot(first, origin);
  if (normals.every(n => dot(n, first) > 1 - 1e-6) && points.every(p => Math.abs(dot(p, first) - offset) <= tolerance)) return { kind: 'plane', normal: first, offset };
  let turned = 0, spread = 0;
  normals.forEach((n, i) => { const s = length(cross(first, n)); if (s > spread) { spread = s; turned = i; } });
  if (spread > 1e-3) {
    const axis = unit(cross(first, normals[turned]));
    // The importer averages normals over neighbouring triangles, so the circle is read from the vertices, which lie on the surface.
    const flat = points.map(p => along(p, axis, -dot(p, axis))), far = (from: (p: Vec) => number) => flat.reduce((best, p) => from(p) > from(best) ? p : best);
    const a = flat[0], b = far(p => length(sub(p, a))), c = far(p => length(cross(sub(p, a), sub(b, a))));
    const u = sub(b, a), v = sub(c, a), w = cross(u, v), area = dot(w, w);
    if (area > tolerance ** 4) {
      const offset = cross(sub([u[0] * dot(v, v), u[1] * dot(v, v), u[2] * dot(v, v)], [v[0] * dot(u, u), v[1] * dot(u, u), v[2] * dot(u, u)]), w);
      const point = along(a, offset, -1 / (2 * area)), radius = length(sub(a, point));
      const round = new Set(flat.map(p => p.map(x => Math.round(x / tolerance)).join())).size > 3
        && normals.every(n => Math.abs(dot(n, axis)) < 1e-3) && flat.every(p => Math.abs(length(sub(p, point)) - radius) <= tolerance);
      if (round) {
        let start = Infinity, end = -Infinity;
        for (const p of points) {
          const t = dot(p, axis);
          start = Math.min(start, t); end = Math.max(end, t);
        }
        const radial = unit(sub(a,point)), tangent = cross(axis,radial);
        const sweep = angularCoverage(flat.map(p => {
          const v = sub(p,point);
          return Math.atan2(dot(v,tangent), dot(v,radial)) + Math.PI;
        }), corners);
        return { kind: 'cylinder', axis, point, radius, sweep, partial: sweep < 2 * Math.PI - 1e-6, inward: dot(first, sub(a, point)) < 0,
          center: along(point, axis, (start + end) / 2) };
      }
    }
  }
  return { kind: 'free', low, high };
}

/** Comparison tolerance in mm for models of this size; tessellation vertices are exact to single precision. */
export const modelTolerance = (meshes: readonly FaceMesh[]) => {
  let reach = 0;
  for (const mesh of meshes) for (let i = 0; i < mesh.positions.length; i++) reach = Math.max(reach, Math.abs(mesh.positions[i]));
  return Math.max(1e-3, reach * 2e-5);
};

/** Every tessellated CAD face of a model. */
export function readFaces(meshes: readonly FaceMesh[], tolerance = modelTolerance(meshes)): Face[] {
  return meshes.flatMap((mesh, m) => mesh.faces.flatMap((range, f) => {
    const ids = new Map<number,number>(), corners: number[] = [];
    for (let corner = range.first * 3; corner < (range.last + 1) * 3; corner++) {
      const id = mesh.index[corner];
      if (!ids.has(id)) ids.set(id,ids.size);
      corners.push(ids.get(id)!);
    }
    if (!ids.size) return [];
    const points = [...ids.keys()].map(id => at(mesh.positions, id)), normals = [...ids.keys()].map(id => unit(at(mesh.normals, id)));
    const low: Vec = [Infinity, Infinity, Infinity], high: Vec = [-Infinity, -Infinity, -Infinity];
    for (const p of points) for (let k = 0; k < 3; k++) { low[k] = Math.min(low[k], p[k]); high[k] = Math.max(high[k], p[k]); }
    return [{ mesh: m, face: f, surface: surfaceOf(points, normals, low, high, tolerance, corners), low, high }];
  }));
}

function sameSurface(a: Surface, b: Surface, tolerance: number): boolean {
  if (a.kind === 'plane' && b.kind === 'plane') return dot(a.normal, b.normal) > 1 - 1e-6 && Math.abs(a.offset - b.offset) <= tolerance;
  if (a.kind === 'cylinder' && b.kind === 'cylinder') return Math.abs(dot(a.axis, b.axis)) > 1 - 1e-6 && Math.abs(a.radius - b.radius) <= tolerance && near(a.point, b.point, tolerance * 2);
  return a.kind === 'free' && b.kind === 'free' && near(a.low, b.low, tolerance * 2) && near(a.high, b.high, tolerance * 2);
}

/** Faces of `model` whose surface `other` does not have: moved, resized or new ones. A face that is only trimmed differently is not listed. */
export const changedFaces = (model: readonly Face[], other: readonly Face[], tolerance: number) =>
  model.filter(face => !other.some(row => sameSurface(face.surface, row.surface, tolerance)));

/** The faces that measure `value`: a cylinder by diameter or radius, or a plane by the distance to a parallel one facing away. */
function measuring(faces: readonly Face[], value: number, tolerance: number): Face[] {
  return faces.filter(({ surface }) => {
    if (surface.kind === 'cylinder') return (!surface.partial && Math.abs(surface.radius * 2 - value) <= tolerance) || Math.abs(surface.radius - value) <= tolerance;
    return surface.kind === 'plane' && faces.some(({ surface: other }) => other.kind === 'plane' && dot(surface.normal, other.normal) < -1 + 1e-6
      && Math.abs(Math.abs(surface.offset + other.offset) - value) <= tolerance);
  });
}

/**
 * The changed faces a parameter edit can be read from: they measure the new value and the old model had faces of that kind
 * measuring the old one. Empty when the geometry gives no such evidence, so a label never points at a guess.
 */
export function facesOfEdit(edit: Pick<ParameterEdit, 'from' | 'to'>, changed: readonly Face[], after: readonly Face[], before: readonly Face[], tolerance: number): Face[] {
  if (edit.from === undefined) return [];
  const old = new Set(measuring(before, edit.from, tolerance).map(face => face.surface.kind));
  return measuring(after, edit.to, tolerance).filter(face => changed.includes(face) && old.has(face.surface.kind));
}

const round = /[孔径圆轴螺]|bore|hole|diam|radius|fillet/i;
/**
 * The faces a parameter's present value is read from, before the new geometry exists. A round dimension is looked for on
 * cylinders when its label names one. Empty when faces in several directions measure the same value.
 */
export function facesToEdit(edit: Pick<ParameterEdit, 'from' | 'label' | 'name'>, faces: readonly Face[], tolerance: number): Face[] {
  if (edit.from === undefined) return [];
  const found = measuring(faces, edit.from, tolerance), cylinders = round.test(edit.label + edit.name);
  const rows = found.filter(({ surface }) => {
    if (surface.kind !== 'cylinder') return !cylinders && surface.kind === 'plane';
    if (!cylinders) return false;
    const label = edit.label + edit.name;
    if (/孔|hole|bore/i.test(label) && (surface.partial || !surface.inward)) return false;
    if (/圆角|fillet/i.test(label) && !surface.partial) return false;
    if (/半径|圆角|radius|fillet/i.test(label)) return Math.abs(surface.radius - edit.from!) <= tolerance;
    if (/直径|孔径|diam/i.test(label)) return Math.abs(surface.radius * 2 - edit.from!) <= tolerance;
    return true;
  });
  const direction = ({ surface }: Face) => surface.kind === 'cylinder' ? surface.axis : surface.kind === 'plane' ? surface.normal : surface.low;
  const size = ({ surface }: Face) => surface.kind === 'cylinder' ? surface.radius : 0;
  return rows.every(row => Math.abs(dot(direction(row), direction(rows[0]))) > 1 - 1e-6 && Math.abs(size(row) - size(rows[0])) <= tolerance) ? rows : [];
}

/** The face whose bounding box in mm is `box`, when exactly one is: checker and previewer number the faces of a solid on their own. */
export function faceInBox(faces: readonly Face[], box: { min: number[]; max: number[]; size: number[] }): Face | undefined {
  const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) < Math.max(0.05, 0.02 * Math.max(...box.size)));
  const rows = faces.filter(face => near(face.low, box.min) && near(face.high, box.max));
  return rows.length === 1 ? rows[0] : undefined;
}
