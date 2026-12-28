import * as THREE from 'three';
import { visibleRegion, type FaceRef } from './region-pick';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { atIso, viewDirection, type StandardView } from './orientation';
import { StudioGrid, studioEnvironment } from './studio-look';
import { faceForTriangle, type CadFaceSelection, type StepEvidence } from './step';
import { explodeMeshes } from './explode';
import { coveredArea } from './free-area';
import { enclosedVolume, morphStarts, reportMorph, type MorphShape } from './morph';
import { readFaces, type FaceMesh } from './changes';
import { plate } from './requirements';
import type { PackageMesh } from './package';
import type { ReviewAnchor } from '../../shared/types';
import { resolveReview, type PreviewIdentity } from './review-selection';
import { metricInput } from './metric-input';
import { measureInWorker } from './measure';
import type { ViewportState } from '../../shared/viewport';
import { tr } from '../../shared/i18n';

/** View direction, distance relative to a fitted view and target relative to the model centre in model radii. */
export type Stance = { direction: [number, number, number]; zoom: number; pan: [number, number, number] };
/** Camera distance per model radius that fits the model into the 34° view. */
const fitDistance = 1.04 / Math.sin(THREE.MathUtils.degToRad(17));
const halfFovTangent = Math.tan(THREE.MathUtils.degToRad(17));
/** A changed version grows or shrinks out of the previous one slowly enough to follow the changed region. */
const morphMs = 2400;
/** Violation tint fades in and out instead of switching. */
const tintMs = 420;
/** Fit all eight projected corners with a margin for controls. Returns half-height in orthographic mode. */
export function fitBox(size: THREE.Vector3, direction: THREE.Vector3, width: number, height: number, ortho: boolean) {
  const right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 0, 1), direction).normalize();
  if (!right.lengthSq()) right.set(1, 0, 0);
  const up = direction.clone().cross(right);
  let distance = 0;
  for (const x of [-.5, .5]) for (const y of [-.5, .5]) for (const z of [-.5, .5]) {
    const corner = new THREE.Vector3(x, y, z).multiply(size);
    const half = Math.max(Math.abs(corner.dot(right)) / width, Math.abs(corner.dot(up)) / height) / .8;
    distance = Math.max(distance, ortho ? half : corner.dot(direction) + half / halfFovTangent);
  }
  return distance;
}

export type MeshInfo = { id: string; name: string; triangles: number; visible: boolean; group?: string; componentId?: string; stepHash?: string; faceCount?: number; units?: 'mm' };
export type Selection = { regionContext?: ReturnType<typeof import('./feature-regions').localFeatures>; feature?: { name: string; faces: { mesh: number; face: number }[] }; meshId: string; name: string; triangle?: number; point?: number[]; bounds: number[]; triangles: number; cadFace?: CadFaceSelection; faceCount?: number; units?: 'mm'; sourceHash?: string; packageMesh?: PackageMesh; review?: Omit<ReviewAnchor, 'file'> };
export type ViewOptions = { edges: boolean; grid: boolean; ortho: boolean; section: number; sectionAxis?: 'x' | 'y' | 'z'; explode: number; mode: 'component' | 'face' | 'region' };
/** A CAD face marked on the model: `swept` also shows the volume it passed through since the previous version. */
export type Mark = { mesh: number; face: number; color: string; opacity?: number; swept?: boolean };
export class CadRenderer {
  onProjectPins?: () => void;
  /** Read the camera used for this frame, including moves followed from a comparison viewport. */
  onOrientation?: () => void;
  renderer: THREE.WebGLRenderer;
  scene = new THREE.Scene();
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera;
  controls: OrbitControls;
  model = new THREE.Group();
  private grid = new StudioGrid();
  private key = new THREE.DirectionalLight(0xfffdf9, 1.35);
  private ground = new THREE.Mesh(this.grid.geometry, new THREE.ShadowMaterial({ opacity: .13, depthWrite: false }));
  /** An analysis field shown in place of the model; the model stays loaded underneath. */
  private field = new THREE.Group();
  private fieldPick?: (triangle: number) => void;
  private meshes: THREE.Mesh[] = [];
  private edges: THREE.LineSegments[] = [];
  private originals = new Map<string, THREE.Vector3>();
  private measurementFrames = new Map<string, THREE.Matrix4>();
  private bounds = new THREE.Box3();
  private highlight = new THREE.Group();
  private observer: ResizeObserver;
  private frameId = 0;
  private down = new THREE.Vector2();
  private disposed = false;
  private identity?: PreviewIdentity;
  private needsRender = true;
  /** Called when the user or a fit moves the camera, so a compared model can show the same view. */
  onMove?: () => void;
  /** Running shape change from the previous version; `rows` hold each position array with its start and end. */
  private morph?: { began: number; zoom: number; time: number; rows: { attribute: THREE.BufferAttribute; from: Float32Array; to: Float32Array }[] };
  private growth?: { last?: number; elapsed: number; base: THREE.Vector3 };
  /** Running change between two construction steps; `still` once the user has taken the camera. */
  private blend?: {
    began: number; duration: number; removing: boolean; still: boolean; old: THREE.Group; group: THREE.Group;
    surfaces: THREE.MeshStandardMaterial[]; lines: THREE.LineBasicMaterial[]; depth: THREE.Mesh[];
    from: { position: THREE.Vector3; target: THREE.Vector3; half: number }; to: { position: THREE.Vector3; target: THREE.Vector3; half: number };
  };
  private following = false;
  private stopAssembly?: () => void;
  private focusFrame = 0;
  private scale = 0;
  private offset = { x: 0, y: 0 };
  /** Running move to the area the cards leave free. */
  private glide?: { began: number; duration: number; done: number; zoom: number; from: { x: number; y: number }; to: { x: number; y: number } };
  private edgeColor = '#24313b';
  /** Marked regions: their overlays, how far they are shown (0 to 1) and the running change of that. */
  private marks: { object: THREE.Mesh; opacity: number }[] = [];
  private shown = 0;
  private veil?: THREE.MeshBasicMaterial;
  private veils: THREE.Mesh[] = [];
  private showing?: { began: number; from: number; to: number };
  /** Start position of every vertex by mesh, where the faces of both versions correspond. */
  private starts = new Map<number, Float32Array>();
  /** CAD faces of the version on screen and of the one it replaced in place; undefined for a newly opened model or a very large one. */
  replaced?: { before: FaceMesh[]; after: FaceMesh[] };
  private options: ViewOptions = { edges: true, grid: true, ortho: false, section: 100, explode: 0, mode: 'component' };
  /** Apply host presentation without reloading geometry or changing the camera. */
  setAppearance(background: string, dark: boolean) {
    this.renderer.setClearColor(background);
    this.veil?.color.set(background);
    this.grid.setInk(dark);
    this.scene.environmentIntensity = dark ? .82 : 1;
    this.ground.material.opacity = dark ? .26 : .13;
    this.edgeColor = dark ? '#0d1216' : '#24313b';
    for (const line of this.edges) (line.material as THREE.LineBasicMaterial).color.set(this.edgeColor);
    this.needsRender = true;
  }
  constructor(private host: HTMLElement, private onPick: (s: Selection | null) => void) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping; this.renderer.toneMappingExposure = 1.12;
    this.renderer.localClippingEnabled = true; this.renderer.shadowMap.enabled = true;
    this.renderer.domElement.setAttribute('aria-label', tr('三维模型视口', '3D model viewport')); host.append(this.renderer.domElement);
    this.camera = new THREE.PerspectiveCamera(34, 1, 0.01, 100000); this.camera.up.set(0, 0, 1);
    this.camera.position.set(140, -180, 140);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement); this.controls.enableDamping = true;
    this.controls.addEventListener('change', () => {
      this.needsRender = true;
      if (this.following) return;
      // An explicit isometric view temporarily uses parallel projection until the user orbits away.
      if (!this.options.ortho && this.camera instanceof THREE.OrthographicCamera && !atIso(this.camera.quaternion)) {
        this.setProjection(false);
      }
      this.onMove?.();
    });
    this.controls.addEventListener('start', () => { cancelAnimationFrame(this.focusFrame); if (this.blend) this.blend.still = true; });
    this.scene.environment = studioEnvironment(this.renderer);
    this.key.castShadow = true;
    this.key.shadow.radius = 4;
    this.key.shadow.bias = -.0004;
    this.ground.receiveShadow = true;
    this.ground.raycast = () => {};
    this.grid.add(this.ground);
    this.scene.add(this.key, this.key.target);
    this.setAppearance('#f1f2ef', false);
    this.scene.add(this.grid, this.model, this.field, this.highlight);
    this.observer = new ResizeObserver(() => this.resize()); this.observer.observe(host); this.resize();
    this.renderer.domElement.addEventListener('pointerdown', this.pointerDown, true);
    this.renderer.domElement.addEventListener('pointermove', this.dragRegion);
    this.renderer.domElement.addEventListener('lostpointercapture', this.cancelRegion);
    this.renderer.domElement.addEventListener('pointerup', this.pointerUp);
    const loop = () => {
      if (this.disposed) return;
      this.controls.update();
      if (this.morph) {
        if (!this.morph.began) this.morph.began = performance.now();
        this.stepMorph((performance.now() - this.morph.began) / morphMs);
      }
      if (this.growth) {
        // Shader compilation on a cold canvas can take longer than the entire animation.
        const now = performance.now();
        this.growth.elapsed += Math.min(64, now - (this.growth.last ?? now));
        this.growth.last = now;
        this.stepGrowth(this.growth.elapsed / 920);
      }
      if (this.blend) this.stepBlend((performance.now() - this.blend.began) / this.blend.duration);
      if (this.glide) this.stepGlide((performance.now() - this.glide.began) / this.glide.duration);
      if (this.showing) this.stepMarks((performance.now() - this.showing.began) / 280);
      if (this.needsRender) {
        this.renderer.render(this.scene, this.camera); this.needsRender = false;
        this.onOrientation?.();
        this.onProjectPins?.();
      }
      this.frameId = requestAnimationFrame(loop);
    }; loop();
  }
  private stepMorph(time: number) {
    const done = time >= 1, t = done ? 1 : time < .5 ? 4 * time ** 3 : 1 - (2 - 2 * time) ** 3 / 2;
    for (const { attribute, from, to } of this.morph!.rows) {
      const array = attribute.array as Float32Array;
      if (done) array.set(to);
      else for (let i = 0; i < array.length; i++) array[i] = from[i] + (to[i] - from[i]) * t;
      attribute.needsUpdate = true;
    }
    // The camera follows half of the size change in log scale: growth still shows on screen, and repeated edits do not drift the view.
    const pull = this.morph!.zoom ** (t - this.morph!.time); this.morph!.time = t;
    if (pull !== 1) this.camera.position.sub(this.controls.target).multiplyScalar(pull).add(this.controls.target);
    if (done) this.morph = undefined;
    reportMorph(done ? null : t); this.needsRender = true;
  }
  /** Shows the final shape at once; picking, measuring and exporting work on it only. */
  settle() {
    this.stopAssembly?.();
    if (this.morph) this.stepMorph(1);
    if (this.growth) this.stepGrowth(1);
    if (this.blend) this.stepBlend(1);
  }
  /** Grows the whole model evenly from where it stands, for a first version without recorded feature steps. */
  grow() {
    this.settle();
    if (this.bounds.isEmpty() || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const base = this.bounds.getCenter(new THREE.Vector3()); base.z = this.bounds.min.z;
    this.growth = { elapsed: 0, base }; this.stepGrowth(0);
  }
  private stepGrowth(time: number) {
    const done = time >= 1, scale = done ? 1 : .03 + .97 * time * time * (3 - 2 * time);
    this.model.scale.setScalar(scale); this.model.position.copy(this.growth!.base).multiplyScalar(1 - scale);
    this.model.updateMatrixWorld(true); this.needsRender = true;
    reportMorph(done ? null : time);
    if (done) { this.growth = undefined; this.refresh(); }
  }
  /**
   * Shows the next construction step. Added material fades in over the previous step; removed material fades out
   * of it, so surfaces present in both stay still. `keepCamera` leaves the view where the user put it.
   */
  advance(group: THREE.Group, frame: THREE.Box3, duration: number, keepCamera: boolean) {
    this.settle();
    const old = this.model.children[0] as THREE.Group, before = this.volume();
    const from = { position: this.camera.position.clone(), target: this.controls.target.clone(), half: this.orthoHalf() };
    this.model.remove(old);
    this.setModel(group, false, frame);
    const to = { position: this.camera.position.clone(), target: this.controls.target.clone(), half: this.orthoHalf() };
    const removing = this.volume() < before, overlay = removing ? old : group, base = removing ? group : old;
    const surfaces: THREE.MeshStandardMaterial[] = [], lines: THREE.LineBasicMaterial[] = [], depth: THREE.Mesh[] = [];
    base.traverse(o => { if (o instanceof THREE.Mesh) Object.assign(o.material, { polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }); });
    const meshes: THREE.Mesh[] = [];
    overlay.traverse(o => {
      if (o instanceof THREE.LineSegments) { o.renderOrder = 3; lines.push(o.material as THREE.LineBasicMaterial); }
      else if (o instanceof THREE.Mesh) meshes.push(o);
    });
    for (const mesh of meshes) {
      const material = mesh.material as THREE.MeshStandardMaterial;
      material.transparent = true; material.needsUpdate = true; mesh.renderOrder = 2; surfaces.push(material);
      // Depth first, so only the nearest surface of the fading step is blended.
      const mask = new THREE.Mesh(mesh.geometry, new THREE.MeshBasicMaterial({ colorWrite: false, transparent: true, side: THREE.DoubleSide }));
      mask.raycast = () => {}; mask.renderOrder = 1; mesh.add(mask); depth.push(mask);
    }
    this.scene.add(old); old.updateMatrixWorld(true);
    if (keepCamera) this.placeCamera(from.position, from.target, from.half);
    this.blend = { began: performance.now(), duration, removing, old, group, surfaces, lines, depth, from, to, still: keepCamera };
    this.stepBlend(0);
  }
  private volume() { return this.shapes().reduce((sum, shape) => sum + enclosedVolume(shape), 0); }
  /** Visible half-height of the orthographic view; 0 in perspective. */
  private orthoHalf() { return this.camera instanceof THREE.OrthographicCamera ? this.camera.top / this.camera.zoom : 0; }
  private placeCamera(position: THREE.Vector3, target: THREE.Vector3, half: number) {
    this.camera.position.copy(position); this.controls.target.copy(target);
    if (this.camera instanceof THREE.OrthographicCamera && half) this.camera.zoom = this.camera.top / half;
    this.camera.updateProjectionMatrix(); this.controls.update();
  }
  private stepBlend(time: number) {
    const blend = this.blend!, done = time >= 1, t = done ? 1 : time * time * (3 - 2 * time), opacity = blend.removing ? 1 - t : t;
    for (const material of blend.surfaces) material.opacity = opacity;
    for (const material of blend.lines) material.opacity = .68 * opacity;
    if (!blend.still) this.placeCamera(blend.from.position.clone().lerp(blend.to.position, t), blend.from.target.clone().lerp(blend.to.target, t), THREE.MathUtils.lerp(blend.from.half, blend.to.half, t));
    this.needsRender = true;
    if (!done) return;
    this.blend = undefined;
    for (const mask of blend.depth) { mask.removeFromParent(); (mask.material as THREE.Material).dispose(); }
    blend.old.removeFromParent(); this.disposeGroup(blend.old);
    blend.group.traverse(o => {
      if (o instanceof THREE.Mesh) { o.renderOrder = 0; Object.assign(o.material, { transparent: false, polygonOffset: false, needsUpdate: true }); }
      else if (o instanceof THREE.LineSegments) o.renderOrder = 0;
    });
  }
  /** Illustrate placement order. Never write exploded positions to the assembly or export. */
  playAssembly(report: (id: string | null) => void) {
    this.settle();
    const nodes = this.model.children[0]?.children.filter(n => n.userData.componentId) ?? [];
    if (nodes.length < 2 || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    this.select(null);
    const center = this.bounds.getCenter(new THREE.Vector3()), travel = this.bounds.getSize(new THREE.Vector3()).length() * .18;
    const rows = nodes.map(node => {
      const away = new THREE.Box3().setFromObject(node).getCenter(new THREE.Vector3()).sub(center);
      if (!away.lengthSq()) away.z = 1;
      return { node, end: node.position.clone(), delta: away.normalize().multiplyScalar(travel) };
    });
    let frame = 0, current = -1;
    const stop = () => {
      if (this.stopAssembly !== stop) return;
      cancelAnimationFrame(frame);
      for (const { node, end } of rows) { node.position.copy(end); node.visible = true; }
      this.model.updateMatrixWorld(true);
      this.needsRender = true; this.stopAssembly = undefined; report(null);
    };
    this.stopAssembly = stop;
    const start = performance.now(), duration = Math.max(90, Math.min(580, 12000 / rows.length));
    const step = (now: number) => {
      const t = (now - start) / duration, index = Math.floor(t);
      if (index >= rows.length) return stop();
      if (index !== current) {
        current = index; report(nodes[index].userData.componentId);
        rows.forEach(({ node, end }, i) => { node.visible = i <= index; node.position.copy(end); });
      }
      const { node, end, delta } = rows[index];
      if (index) node.position.copy(end).addScaledVector(delta, (1 - (t - index)) ** 3);
      this.needsRender = true; frame = requestAnimationFrame(step);
    };
    step(start);
    return stop;
  }
  focusComponent(id: string) {
    this.settle();
    const node = this.model.children[0]?.children.find(n => n.userData.componentId === id);
    if (!node) return;
    const box = new THREE.Box3().setFromObject(node);
    if (box.isEmpty()) return;
    this.select(null);
    this.highlight.add(new THREE.Box3Helper(box, new THREE.Color('#364e60')));
    this.focusBox(box);
  }
  focusFaces(rows: { mesh: number; face: number }[]) {
    const box = new THREE.Box3();
    for (const { mesh, face } of rows) {
      const m = this.meshes[mesh];
      if (m?.userData.step?.faces[face]) for (const point of this.faceTriangles(m, face)) box.expandByPoint(point);
    }
    if (!box.isEmpty()) this.focusBox(box);
  }
  private focusBox(box: THREE.Box3, direction?: THREE.Vector3) {
    cancelAnimationFrame(this.focusFrame);
    // A turn leaves temporary ISO. Capture the starting distance in the projection used throughout the turn.
    if (direction) this.setProjection(this.options.ortho);
    const start = performance.now(), from = this.controls.target.clone(), to = box.getCenter(new THREE.Vector3());
    const offset = this.camera.position.clone().sub(from), initial = this.camera.zoom;
    const turn = direction && new THREE.Quaternion().setFromUnitVectors(offset.clone().normalize(), direction);
    const rotation = new THREE.Quaternion();
    const ratio = THREE.MathUtils.clamp(box.getSize(new THREE.Vector3()).length() / this.bounds.getSize(new THREE.Vector3()).length() * 1.7, .32, 1);
    const distance = this.bounds.getSize(new THREE.Vector3()).length() * .5 * this.scale * fitDistance;
    const step = (now: number) => {
      const t = 1 - (1 - Math.min(1, (now - start) / 340)) ** 3;
      this.controls.target.lerpVectors(from, to, t);
      this.camera.position.copy(offset);
      if (turn) this.camera.position.applyQuaternion(rotation.identity().slerp(turn, t));
      if (this.camera instanceof THREE.OrthographicCamera) this.camera.zoom = THREE.MathUtils.lerp(initial, 1 / ratio, t);
      else this.camera.position.setLength(THREE.MathUtils.lerp(offset.length(), distance * ratio, t));
      this.camera.position.add(this.controls.target); this.camera.updateProjectionMatrix(); this.controls.update(); this.needsRender = true;
      if (t < 1) this.focusFrame = requestAnimationFrame(step);
    };
    step(matchMedia('(prefers-reduced-motion: reduce)').matches ? start + 340 : start);
  }
  private shapes() {
    return this.meshes.map(mesh => ({ matrix: mesh.matrixWorld.clone(), positions: mesh.geometry.getAttribute('position').array, index: mesh.geometry.index?.array ?? null, faces: (mesh.userData.step as StepEvidence | undefined)?.faces }));
  }
  /** Lets the new version grow out of the previous one when both have the same parts. */
  private startMorph(before: ReturnType<CadRenderer['shapes']>, growth: number, initial?: Float32Array) {
    // Interpolating more vertices than this every frame stutters; large models switch at once.
    if (before.reduce((sum, shape) => sum + shape.positions.length / 3, 0) > 400_000) return;
    if (before.length !== this.meshes.length || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const rows: NonNullable<CadRenderer['morph']>['rows'] = [], seen = new Set<THREE.BufferGeometry>();
    let moved = false;
    this.meshes.forEach((mesh, i) => {
      const attribute = mesh.geometry.getAttribute('position');
      if (seen.has(mesh.geometry) || !(attribute instanceof THREE.BufferAttribute) || !(attribute.array instanceof Float32Array) || !before[i].matrix.equals(mesh.matrixWorld)) return;
      seen.add(mesh.geometry);
      const shape: MorphShape = { positions: attribute.array, index: mesh.geometry.index?.array ?? null, faces: (mesh.userData.step as StepEvidence | undefined)?.faces };
      const to = attribute.array.slice(), from = initial ?? morphStarts(before[i], shape), start = new Map<string, number>();
      for (let v = 0; v < to.length; v += 3) { start.set(`${to[v]},${to[v + 1]},${to[v + 2]}`, v); moved ||= Math.hypot(from[v] - to[v], from[v + 1] - to[v + 1], from[v + 2] - to[v + 2]) > 1e-4; }
      rows.push({ attribute, from, to });
      if (shape.faces?.length === before[i].faces?.length) this.starts.set(i, from);
      const line = this.edges[i].geometry.getAttribute('position') as THREE.BufferAttribute, ends = (line.array as Float32Array).slice(), begins = ends.slice();
      for (let v = 0; v < ends.length; v += 3) { const at = start.get(`${ends[v]},${ends[v + 1]},${ends[v + 2]}`); if (at !== undefined) begins.set(from.subarray(at, at + 3), v); }
      rows.push({ attribute: line, from: begins, to: ends });
    });
    if (!moved) return;
    this.morph = { began: 0, zoom: Math.sqrt(growth), time: 0, rows }; this.stepMorph(0);
    // setModel reframed before the morph existed; that pan now drifts with the shape.
    if (this.glide) this.glide.duration = morphMs;
  }
  private region = new Map<string, FaceRef>();
  private marquee?: HTMLDivElement;
  private pointerDown = (e: PointerEvent) => {
    this.down.set(e.clientX, e.clientY);
    if (e.button !== 0 || this.options.mode !== 'region' || this.field.children.length) return;
    e.stopImmediatePropagation();
    cancelAnimationFrame(this.focusFrame);
    this.renderer.domElement.setPointerCapture(e.pointerId);
    this.marquee = document.createElement('div');
    this.marquee.className = 'region-marquee';
    document.body.append(this.marquee);
    this.dragRegion(e);
  };
  private dragRegion = (e: PointerEvent) => {
    if (!this.marquee) return;
    const bounds = this.renderer.domElement.getBoundingClientRect();
    const { x, y } = this.down;
    Object.assign(this.marquee.style, {
      clipPath: `inset(${bounds.top - Math.min(y,e.clientY)}px ${Math.max(x,e.clientX) - bounds.right}px ${Math.max(y,e.clientY) - bounds.bottom}px ${bounds.left - Math.min(x,e.clientX)}px)`,
      left: Math.min(this.down.x, e.clientX) + 'px', top: Math.min(this.down.y, e.clientY) + 'px',
      width: Math.abs(this.down.x - e.clientX) + 'px', height: Math.abs(this.down.y - e.clientY) + 'px',
    });
  };
  private cancelRegion = () => { this.marquee?.remove(); this.marquee = undefined; };
  /** Adds faces to the selected set; with `toggle`, a face that is already selected is removed instead. */
  private updateRegion(faces: FaceRef[], toggle = false) {
    if (!faces.length) return;
    for (const f of faces) {
      const key = f.mesh + ':' + f.face;
      if (toggle && this.region.has(key)) this.region.delete(key);
      else this.region.set(key, f);
    }
    const rows = [...this.region.values()];
    if (rows.length === 1) {
      const mesh = this.meshes[rows[0].mesh];
      this.select(mesh.uuid, (mesh.userData.step as StepEvidence).faces[rows[0].face].first, undefined, true);
    } else if (rows.length) this.selectFeature(tr('选区 · ' + rows.length + ' 面', `Selection · ${rows.length} faces`), rows, true);
    else this.select(null);
  }
  /** The first visible, unclipped surface under the pointer. */
  private hitAt(e: MouseEvent) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ray = new THREE.Raycaster(); ray.setFromCamera(new THREE.Vector2((e.clientX - rect.left) / rect.width * 2 - 1, -(e.clientY - rect.top) / rect.height * 2 + 1), this.camera);
    return { ray, hit: ray.intersectObjects(this.meshes.filter(m => m.visible && m.userData.packageMesh?.selectable !== false), false).find(h => !this.renderer.clippingPlanes.some(p => p.distanceToPoint(h.point) < 0)) };
  }
  /** The CAD face under a hit, in face and region modes only. */
  private hitFace(hit: THREE.Intersection | undefined): FaceRef | undefined {
    if (!hit || hit.faceIndex == null || this.options.mode === 'component') return;
    const face = faceForTriangle(hit.object.userData.step, hit.faceIndex);
    return face && { mesh: this.meshes.indexOf(hit.object as THREE.Mesh), face: face.index };
  }
  private pointerUp = (e: PointerEvent) => {
    this.settle();
    if (this.marquee && e.button === 0) {
      this.cancelRegion();
      const end = new THREE.Vector2(e.clientX, e.clientY);
      if (this.down.distanceTo(end) > 5) {
        this.updateRegion(visibleRegion(this.renderer, this.camera, this.meshes, new THREE.Box2().setFromPoints([this.down, end])), false);
        return;
      }
    }
    if (e.button !== 0 || this.down.distanceTo(new THREE.Vector2(e.clientX, e.clientY)) > 5) return;
    const { ray, hit } = this.hitAt(e);
    if (this.field.children.length) {
      const face = ray.intersectObject(this.field, true).find(h => h.object instanceof THREE.Mesh)?.faceIndex;
      if (face != null) this.fieldPick?.(face);
      return;
    }
    // A click adds a CAD face and a second click on a selected face removes it; a click on empty space in face mode clears them.
    const face = this.hitFace(hit);
    if (face) { this.updateRegion([face], true); return; }
    if (this.options.mode === 'region') return;
    if (!hit) { this.select(null); return; }
    this.select(hit.object.uuid, this.options.mode === 'face' ? hit.faceIndex ?? undefined : undefined, hit.point);
  };
  private clearHighlight() { this.highlight.traverse(o => { if (o instanceof THREE.Mesh || o instanceof THREE.LineSegments) { o.geometry.dispose(); const mats = Array.isArray(o.material) ? o.material : [o.material]; mats.forEach(m => m.dispose()); } }); this.highlight.clear(); }
  select(id: string | null, triangle?: number, point?: THREE.Vector3, keepRegion = false) {
    if (!keepRegion) this.region.clear();
    this.needsRender = true;
    this.clearHighlight(); const mesh = this.meshes.find(m => m.uuid === id);
    if (!mesh || !mesh.visible || mesh.userData.packageMesh?.selectable === false) { this.onPick(null); return; }
    mesh.updateWorldMatrix(true, false);
    const evidence = mesh.userData.step as StepEvidence | undefined;
    const cadFace = faceForTriangle(evidence, triangle);
    let target: THREE.Object3D = mesh;
    if (triangle === undefined) {
      for (let node: THREE.Object3D | null = mesh; node; node = node.parent) {
        if (node.userData.componentId) { target = node; break; }
      }
    }
    const box = new THREE.Box3().setFromObject(target);
    if (triangle !== undefined) {
      const geo = mesh.geometry, pos = geo.getAttribute('position'), idx = geo.index;
      const first = cadFace?.firstTriangle ?? triangle, last = cadFace?.lastTriangle ?? triangle;
      const vertices = new Float32Array((last - first + 1) * 9), vertex = new THREE.Vector3();
      for (let i = first * 3; i < (last + 1) * 3; i++) vertex.fromBufferAttribute(pos, idx ? idx.getX(i) : i).applyMatrix4(mesh.matrixWorld).toArray(vertices, (i - first * 3) * 3);
      const surface = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
      const boundary = new THREE.EdgesGeometry(surface, 55);
      this.highlight.add(new THREE.Mesh(surface, new THREE.MeshBasicMaterial({
        color: '#8265cf', transparent: true, opacity: .48, depthWrite: false, side: THREE.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2,
      })));
      this.highlight.add(new THREE.LineSegments(boundary, new THREE.LineBasicMaterial({ color: '#243e50', depthTest: false, transparent: true })));
    } else {
      const helper = new THREE.Box3Helper(box, new THREE.Color('#364e60')); this.highlight.add(helper);
    }
    const size = box.getSize(new THREE.Vector3());
    const units = evidence?.units || (mesh.userData.packageMesh ? 'mm' : undefined);
    const review: Omit<ReviewAnchor, 'file'> | undefined = this.identity ? { ...this.identity, meshKey: mesh.userData.reviewKey, name: mesh.name, kind: cadFace ? 'step-face' : triangle !== undefined ? 'triangle' : 'component', faceIndex: cadFace?.index, triangleIndex: triangle, nodeId: mesh.userData.packageMesh?.nodeId, definitionId: mesh.userData.packageMesh?.definitionId, bounds: size.toArray(), units } : undefined;
    this.onPick({ meshId: mesh.uuid, name: mesh.userData.componentName ?? mesh.name, triangle, point: point?.toArray(), bounds: size.toArray(), triangles: (mesh.geometry.index?.count ?? mesh.geometry.attributes.position?.count ?? 0) / 3, cadFace, faceCount: evidence?.faces.length, units, sourceHash: evidence?.sourceHash, packageMesh: mesh.userData.packageMesh, review });
  }
  /** The CAD faces of every mesh for comparing two versions, or null for a model without CAD faces. */
  faceMeshes(): FaceMesh[] | null {
    const rows = this.meshes.map(mesh => ({ positions: mesh.geometry.getAttribute('position')?.array, normals: mesh.geometry.getAttribute('normal')?.array, index: mesh.geometry.index?.array, faces: (mesh.userData.step as StepEvidence | undefined)?.faces }));
    return rows.length && rows.every(row => row.positions && row.normals && row.index && row.faces) ? rows as FaceMesh[] : null;
  }
  private faceTriangles(mesh: THREE.Mesh, face: number) {
    const { first, last } = (mesh.userData.step as StepEvidence).faces[face], position = mesh.geometry.getAttribute('position'), index = mesh.geometry.index!;
    return Array.from({ length: (last - first + 1) * 3 }, (_, i) => new THREE.Vector3().fromBufferAttribute(position, index.getX(first * 3 + i)).applyMatrix4(mesh.matrixWorld));
  }
  /** Covers faces with a lit colour until the next selection or display change. */
  light(faces: { mesh: number; face: number; color: string }[]) {
    for (const { mesh, face, color } of faces) {
      const geometry = new THREE.BufferGeometry().setFromPoints(this.faceTriangles(this.meshes[mesh], face)); geometry.computeVertexNormals();
      this.highlight.add(new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color, metalness: 0.25, roughness: 0.45, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 0, polygonOffsetUnits: -1 })));
    }
    this.needsRender = true;
  }
  /** Verification overlays have their own lifetime, independent of selections and edit animation. */
  showViolations(rows: { mesh: number; face: number }[]) {
    const overlays = rows.map(({ mesh, face }) => {
      const owner = this.meshes[mesh], range = (owner.userData.step as StepEvidence).faces[face];
      const geometry = new THREE.BufferGeometry().setIndex(Array.from(owner.geometry.index!.array.slice(range.first * 3, (range.last + 1) * 3)));
      geometry.setAttribute('position', owner.geometry.getAttribute('position'));
      const overlay = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color: '#cf4052', transparent: true,
        opacity: 0, depthWrite: false, polygonOffset: true, polygonOffsetUnits: -1, side: THREE.DoubleSide }));
      overlay.raycast = () => {};
      owner.add(overlay);
      return overlay;
    });
    let frame = 0;
    const fade = (to: number, done?: () => void) => {
      cancelAnimationFrame(frame);
      const start = performance.now(), from = overlays[0]?.material.opacity ?? 0;
      const step = (now: number) => {
        const t = this.disposed ? 1 : Math.min(1, (now - start) / tintMs);
        for (const overlay of overlays) overlay.material.opacity = from + (to - from) * t * (2 - t);
        this.needsRender = true;
        if (t < 1) frame = requestAnimationFrame(step); else done?.();
      };
      step(matchMedia('(prefers-reduced-motion: reduce)').matches ? start + tintMs : start);
    };
    fade(0.55);
    return () => fade(0, () => {
      for (const overlay of overlays) {
        overlay.removeFromParent(); overlay.geometry.dispose(); overlay.material.dispose();
      }
      this.needsRender = true;
    });
  }
  /** Highlight affected surfaces without changing the user’s camera. */
  mark(marks: Mark[], edit = false) {
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (marks.length) {
      this.clearMarks();
      this.shown = 0;
      for (const { mesh: index, face, color, opacity = 1, swept } of marks) {
        const mesh = this.meshes[index], range = (mesh?.userData.step as StepEvidence | undefined)?.faces[face]; if (!range) continue;
        const corners = Array.from(mesh.geometry.index!.array.slice(range.first * 3, (range.last + 1) * 3));
        const surface = new THREE.BufferGeometry().setIndex(corners);
        for (const name of ['position', 'normal']) surface.setAttribute(name, mesh.geometry.getAttribute(name));
        this.addMark(mesh, new THREE.Mesh(surface, new THREE.MeshStandardMaterial({ color, metalness: 0.2, roughness: 0.5, side: THREE.DoubleSide, transparent: true, polygonOffset: true, polygonOffsetFactor: 0, polygonOffsetUnits: -1 })), opacity);
        const from = swept && this.starts.get(index), to = this.replaced?.after[index]?.positions;
        if (from && to) this.addSweep(mesh, corners, from, to, color);
      }
    }
    if (edit && this.marks.length) {
      this.veil = new THREE.MeshBasicMaterial({ color: this.renderer.getClearColor(new THREE.Color()), transparent: true, depthWrite: false, toneMapped: false });
      for (const mesh of this.meshes) {
        const veil = new THREE.Mesh(mesh.geometry, this.veil);
        veil.raycast = () => {}; veil.renderOrder = 1; mesh.add(veil); this.veils.push(veil);
      }
    }
    this.showing = { began: performance.now(), from: this.shown, to: this.marks.length && marks.length ? 1 : 0 };
    this.stepMarks(reduced ? 1 : 0);
  }
  private addMark(mesh: THREE.Mesh, object: THREE.Mesh, opacity: number) {
    object.raycast = () => {}; object.frustumCulled = false; object.renderOrder = 2; mesh.add(object); this.marks.push({ object, opacity });
  }
  /** The volume between the old and the new place of a face. */
  private addSweep(mesh: THREE.Mesh, corners: number[], from: ArrayLike<number>, to: ArrayLike<number>, color: string) {
    const at = (array: ArrayLike<number>, id: number) => [array[id * 3], array[id * 3 + 1], array[id * 3 + 2]];
    if (!corners.some(id => Math.hypot(...at(from, id).map((v, k) => v - to[id * 3 + k])) > 1e-3)) return;
    const rim = new Map<string, [number, number] | null>();
    for (let i = 0; i < corners.length; i += 3) for (let k = 0; k < 3; k++) {
      const a = corners[i + k], b = corners[i + (k + 1) % 3], key = a < b ? `${a},${b}` : `${b},${a}`;
      rim.set(key, rim.has(key) ? null : [a, b]);
    }
    const edges = [...rim.values()].filter(edge => edge !== null);
    const body = corners.flatMap(id => at(from, id)).concat(corners.flatMap(id => at(to, id)),
      edges.flatMap(([a, b]) => [...at(from, a), ...at(from, b), ...at(to, b), ...at(from, a), ...at(to, b), ...at(to, a)]));
    this.addMark(mesh, new THREE.Mesh(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(body, 3)), new THREE.MeshBasicMaterial({ color, transparent: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 })), 0.16);
  }
  private stepMarks(time: number) {
    const { from, to } = this.showing!, t = time >= 1 ? 1 : 1 - (1 - time) ** 3;
    this.shown = from + (to - from) * t;
    if (this.veil) this.veil.opacity = .16 * this.shown;
    for (const { object, opacity } of this.marks) (object.material as THREE.Material).opacity = opacity * this.shown;
    if (t === 1) { this.showing = undefined; if (!to) this.clearMarks(); }
    this.needsRender = true;
  }
  private clearMarks() {
    for (const veil of this.veils) veil.removeFromParent();
    this.veils = [];
    this.veil?.dispose(); this.veil = undefined;
    for (const { object } of this.marks) {
      object.removeFromParent();
      // Shared with the model, whose buffers stay in use.
      for (const name of ['position', 'normal']) object.geometry.deleteAttribute(name);
      object.geometry.dispose(); (object.material as THREE.Material).dispose();
    }
    this.marks = [];
  }
  /** The visible triangle of a face closest to its middle, or null when the face is hidden. */
  visibleTriangle(meshIndex: number, face: number): number | null {
    const mesh = this.meshes[meshIndex], corners = this.faceTriangles(mesh, face), ray = new THREE.Raycaster(), first = (mesh.userData.step as StepEvidence).faces[face].first;
    const centers = Array.from({ length: corners.length / 3 }, (_, i) => ({ i, at: corners[i * 3].clone().add(corners[i * 3 + 1]).add(corners[i * 3 + 2]).divideScalar(3) }));
    const middle = new THREE.Box3().setFromPoints(corners).getCenter(new THREE.Vector3()), slack = this.bounds.getSize(new THREE.Vector3()).length() * 1e-4;
    this.camera.updateMatrixWorld();
    for (const { i, at } of centers.sort((a, b) => a.at.distanceTo(middle) - b.at.distanceTo(middle)).slice(0, 200)) {
      const seen = at.clone().project(this.camera);
      if (Math.abs(seen.x) > 0.98 || Math.abs(seen.y) > 0.98) continue;
      ray.setFromCamera(new THREE.Vector2(seen.x, seen.y), this.camera);
      const hit = ray.intersectObjects(this.meshes.filter(m => m.visible), false)[0];
      if (hit && hit.distance >= ray.ray.origin.distanceTo(at) - slack) return first + i;
    }
    return null;
  }
  pinPosition(id: string, face: number, triangle: number, checkDepth: boolean) {
    const index = this.meshes.findIndex(m => m.uuid === id), mesh = this.meshes[index];
    const range = mesh?.userData.step?.faces[face];
    if (!this.model.visible || !mesh?.visible || !range || triangle < range.first || triangle > range.last) return null;
    const point = this.project(index, triangle);
    if (point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1) return null;
    if (!checkDepth) return point;
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(point.x * 2 - 1, 1 - point.y * 2), this.camera);
    const hit = ray.intersectObjects(this.meshes.filter(m => m.visible), false)
      .find(h => this.renderer.clippingPlanes.every(plane => plane.distanceToPoint(h.point) >= 0));
    return { ...point, occluded: hit?.object !== mesh || hit.faceIndex !== triangle };
  }
  /** Middle of a triangle as canvas fractions from the top left, as the model stands now. */
  project(meshIndex: number, triangle: number): { x: number; y: number } {
    const mesh = this.meshes[meshIndex], position = mesh.geometry.getAttribute('position'), index = mesh.geometry.index!, middle = new THREE.Vector3(), corner = new THREE.Vector3();
    for (let k = 0; k < 3; k++) middle.add(corner.fromBufferAttribute(position, index.getX(triangle * 3 + k)));
    middle.divideScalar(3).applyMatrix4(mesh.matrixWorld).project(this.camera);
    return { x: (middle.x + 1) / 2, y: (1 - middle.y) / 2 };
  }
  /** The model's extent on the canvas as fractions from the top left. */
  extent() {
    const { min, max } = this.bounds, at = new THREE.Vector3(), box = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    for (let i = 0; i < 8; i++) {
      at.set(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z).project(this.camera);
      const x = (at.x + 1) / 2, y = (1 - at.y) / 2;
      box.left = Math.min(box.left, x); box.right = Math.max(box.right, x); box.top = Math.min(box.top, y); box.bottom = Math.max(box.bottom, y);
    }
    return box;
  }
  /** Where a face shows on the canvas, as fractions from the top left: the visible triangle closest to the face centre, or null when it is hidden. */
  spot(meshIndex: number, face: number): { x: number; y: number } | null {
    const triangle = this.visibleTriangle(meshIndex, face);
    return triangle === null ? null : this.project(meshIndex, triangle);
  }
  /** A point of the shown field in mm as fractions from the top left, or null outside the canvas or behind the surface. */
  spotOfPoint(point: number[]): { x: number; y: number } | null {
    const at = new THREE.Vector3().fromArray(point), seen = at.clone().project(this.camera), ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(seen.x, seen.y), this.camera);
    const size = new THREE.Box3().setFromObject(this.field).getSize(new THREE.Vector3()).length(), hit = ray.intersectObject(this.field, true).find(h => h.object instanceof THREE.Mesh);
    return Math.abs(seen.x) > 0.98 || Math.abs(seen.y) > 0.98 || (hit && hit.distance < ray.ray.origin.distanceTo(at) - size * 5e-3) ? null : { x: (seen.x + 1) / 2, y: (1 - seen.y) / 2 };
  }
  locateReview(anchor: ReviewAnchor) {
    try { const { mesh, triangle } = resolveReview(this.meshes, this.identity, anchor); mesh.visible = true; this.select(mesh.uuid, triangle); return { meshId: mesh.uuid }; }
    catch (e) { return { error: (e as Error).message }; }
  }
  measure(anchor: ReviewAnchor, signal: AbortSignal) {
    this.settle();
    const { mesh, triangle } = resolveReview(this.meshes, this.identity, anchor);
    const frame = this.measurementFrames.get(mesh.uuid); if (!frame) throw new Error(tr('测量坐标系已失效，请重新载入模型', 'The measurement frame is no longer valid. Reload the model'));
    const face = faceForTriangle(mesh.userData.step as StepEvidence | undefined, triangle);
    return measureInWorker(metricInput(mesh, frame, face?.firstTriangle ?? triangle ?? 0, face?.lastTriangle ?? triangle), signal);
  }
  selectFeature(name: string, faces: FaceRef[], region = false) {
    this.settle();
    if (!region) this.region.clear();
    const first = this.meshes[faces[0].mesh];
    if (!faces.every(f => this.meshes[f.mesh]?.visible)) return;
    this.clearHighlight();
    const box = new THREE.Box3();
    let triangles = 0;
    for (const { mesh, face } of faces) {
      const points = this.faceTriangles(this.meshes[mesh], face);
      triangles += points.length / 3;
      for (const p of points) box.expandByPoint(p);
    }
    this.light(faces.map(f => ({ ...f, color: '#927ad5' })));
    this.onPick({ meshId: first.uuid, name, feature: { name, faces }, triangles,
      bounds: box.getSize(new THREE.Vector3()).toArray(), units: 'mm' });
    if (!region) this.focusBox(box);
  }
  /** Check sight lines from outside the part before rotating to an occluded face. */
  private faceDirection(points: THREE.Vector3[]) {
    const center = this.bounds.getCenter(new THREE.Vector3());
    const reach = this.bounds.getSize(new THREE.Vector3()).length() * 2;
    const visible = this.meshes.filter(m => m.visible);
    const ray = new THREE.Raycaster();
    const stride = Math.ceil(points.length / 36) * 3;
    for (let i = 0; i < points.length; i += stride) {
      const triangle = new THREE.Triangle(points[i], points[i + 1], points[i + 2]);
      const point = triangle.getMidpoint(new THREE.Vector3());
      const normal = triangle.getNormal(new THREE.Vector3());
      const radial = point.clone().sub(center).normalize();
      for (const dir of [normal.clone().add(radial).normalize(), normal, radial]) {
        if (!dir.lengthSq()) continue;
        ray.set(point.clone().addScaledVector(dir, reach), dir.clone().negate());
        const hit = ray.intersectObjects(visible, false)[0];
        if (hit && Math.abs(hit.distance - reach) < reach * 1e-5) return dir;
      }
    }
  }
  selectFace(id: string, index: number) {
    this.settle();
    const mesh = this.meshes.find(m => m.uuid === id), evidence = mesh?.userData.step as StepEvidence | undefined;
    if (!Number.isSafeInteger(index) || !evidence?.faces[index] || evidence.faces[index].last < evidence.faces[index].first) return false;
    if (!mesh?.visible) return false;
    this.select(id, evidence.faces[index].first);
    const points = this.faceTriangles(mesh, index);
    const hidden = this.visibleTriangle(this.meshes.indexOf(mesh), index) === null;
    this.focusBox(new THREE.Box3().setFromPoints(points), hidden ? this.faceDirection(points) : undefined);
    return true;
  }
  /** Shows `group` (metres) instead of the model until called with null; `pick` receives the clicked triangle. The camera moves only when the field lies elsewhere than the model. */
  setField(group: THREE.Group | null, pick?: (triangle: number) => void) {
    this.clearHighlight(); this.onPick(null); this.disposeGroup(this.field); this.field.clear();
    this.fieldPick = pick; this.model.visible = !group; this.needsRender = true;
    this.renderer.domElement.style.cursor = group && pick ? 'crosshair' : '';
    if (!group) return;
    group.scale.setScalar(1000); this.field.add(group); group.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.field), tolerance = box.getSize(new THREE.Vector3()).length() * 0.1;
    if (this.bounds.isEmpty() || box.min.distanceTo(this.bounds.min) > tolerance || box.max.distanceTo(this.bounds.max) > tolerance) { this.frameGround(box); this.fit(); }
  }
  // Test the unshifted view so the previous avoidance offset cannot cause oscillation.
  private inspectorShift(cover: DOMRect, rect: DOMRect) {
    if (this.field.children.length) return null;
    const camera = this.camera.clone();
    camera.clearViewOffset();
    const ratio = (rect.height / Math.min(rect.width, rect.height)) / (this.scale || 1);
    if (camera instanceof THREE.OrthographicCamera) camera.zoom /= ratio;
    else camera.position.sub(this.controls.target).multiplyScalar(ratio).add(this.controls.target);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    const area = new THREE.Box3(
      new THREE.Vector3(2 * (cover.left - rect.left - 8) / rect.width - 1, 1 - 2 * (cover.bottom - rect.top + 8) / rect.height, -1),
      new THREE.Vector3(1, 1, 1),
    );
    const projection = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const triangle = new THREE.Triangle();
    let left = 1, bottom = 1, dx = 0, dy = 0;
    for (const mesh of this.meshes) {
      if (!mesh.visible) continue;
      const geo = mesh.geometry, positions = geo.getAttribute('position'), index = geo.index;
      if (!geo.boundingBox) geo.computeBoundingBox();
      const matrix = new THREE.Matrix4().multiplyMatrices(projection, mesh.matrixWorld);
      const bounds = geo.boundingBox!.clone().applyMatrix4(matrix);
      left = Math.min(left, bounds.min.x);
      bottom = Math.min(bottom, bounds.min.y);
      if (!area.intersectsBox(bounds)) continue;
      const vertex = (v: THREE.Vector3, i: number) => v.fromBufferAttribute(positions, index ? index.getX(i) : i).applyMatrix4(matrix);
      for (let i = 0; i < (index?.count ?? positions.count); i += 3) {
        vertex(triangle.a, i); vertex(triangle.b, i + 1); vertex(triangle.c, i + 2);
        if (!area.intersectsTriangle(triangle)) continue;
        const { a, b, c } = triangle;
        dx = Math.max(dx, Math.max(a.x, b.x, c.x) - area.min.x);
        dy = Math.max(dy, Math.max(a.y, b.y, c.y) - area.min.y);
      }
    }
    if (!dx || !dy) return { x: 0, y: 0 };
    const x = dx * rect.width / 2, y = dy * rect.height / 2;
    const fitsLeft = x + 16 < (left + 1) * rect.width / 2;
    const fitsBelow = y + 88 < (bottom + 1) * rect.height / 2;
    if (fitsBelow && (!fitsLeft || y < x)) return { x: 0, y: -y };
    return fitsLeft ? { x, y: 0 } : null;
  }
  refresh() {
    if (this.glide) this.stepGlide(1);
    let shift = { x: 0, y: 0 };
    const analyzing = !!this.host.closest('.studio-stage')?.querySelector('[data-covers="hud"]');
    const { width, height, left, right, top, bottom, scale } = coveredArea(this.host, (cover, rect) => {
      if (analyzing) return true;
      const move = this.inspectorShift(cover, rect);
      if (!move) return true;
      shift = move;
      return false;
    });
    const to = left || right || top || bottom ? { x: (right - left) / 2, y: (bottom - top) / 2 } : shift;
    let zoom = this.scale ? scale / this.scale : 1;
    // A wide part can fill the horizontal span even when the shorter canvas
    // dimension is unchanged. Fit the actual projected extents between cards.
    if (analyzing && !this.bounds.isEmpty() && width > left+right && height > top+bottom) {
      const away = this.camera.position.clone().sub(this.controls.target);
      const ortho = this.camera instanceof THREE.OrthographicCamera;
      const distance = this.camera instanceof THREE.OrthographicCamera
        ? (this.camera.top-this.camera.bottom)/(2*this.camera.zoom) : away.length();
      const fit = fitBox(this.bounds.getSize(new THREE.Vector3()), away.normalize(),
        (width-left-right)/height, (height-top-bottom)/height, ortho);
      if (distance > 0) zoom = Math.max(zoom, fit / distance);
    }
    this.scale = scale;
    if (Math.abs(zoom - 1) < 0.01 && Math.abs(to.x - this.offset.x) + Math.abs(to.y - this.offset.y) < 1) return;
    this.glide = { began: performance.now(), duration: this.morph ? morphMs : 220, done: 0, zoom, from: this.offset, to };
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) this.stepGlide(1);
  }
  private stepGlide(time: number) {
    const { done, zoom, from, to } = this.glide!, t = time >= 1 ? 1 : 1 - (1 - time) ** 3, step = zoom ** (t - done), target = this.controls.target;
    this.glide!.done = t;
    this.camera.position.sub(target).multiplyScalar(step).add(target);
    if (this.camera instanceof THREE.OrthographicCamera) this.camera.zoom /= step;
    this.offset = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
    if (t === 1) this.glide = undefined;
    this.applyOffset(); this.controls.update();
  }
  private applyOffset() {
    const width = Math.max(this.host.clientWidth, 1), height = Math.max(this.host.clientHeight, 1);
    this.camera.setViewOffset(width, height, this.offset.x, this.offset.y, width, height);
    this.camera.updateProjectionMatrix(); this.needsRender = true;
  }
  /** Overall size of the model in mm, or null without one. */
  size(): [number, number, number] | null { return this.bounds.isEmpty() ? null : this.bounds.getSize(new THREE.Vector3()).toArray(); }
  /** The view relative to the model, so it can be applied to a model of another size. */
  stance(): Stance | null {
    if (this.bounds.isEmpty() || !this.scale) return null;
    const away = this.camera.position.clone().sub(this.controls.target), radius = this.bounds.getSize(new THREE.Vector3()).length() / 2;
    // Restore temporary ISO in the preferred projection at the same target-plane scale.
    const distance = this.camera instanceof THREE.OrthographicCamera ? this.orthoHalf() / halfFovTangent : away.length();
    const zoom = this.options.ortho ? 1 / this.camera.zoom : distance / (radius * this.scale * fitDistance);
    return { direction: away.normalize().toArray(), zoom, pan: this.controls.target.clone().sub(this.bounds.getCenter(new THREE.Vector3())).divideScalar(radius).toArray() };
  }
  /** Takes over the view direction, distance and centre of another renderer. */
  look(other: CadRenderer) {
    this.following = true; if (this.glide) this.glide.zoom = 1;
    this.setProjection(other.camera instanceof THREE.OrthographicCamera);
    if (this.camera instanceof THREE.OrthographicCamera && other.camera instanceof THREE.OrthographicCamera) {
      const aspect = this.camera.right / this.camera.top;
      this.camera.top = other.camera.top; this.camera.bottom = -this.camera.top;
      this.camera.right = this.camera.top * aspect; this.camera.left = -this.camera.right;
    }
    this.camera.position.copy(other.camera.position); this.controls.target.copy(other.controls.target); this.camera.zoom = other.camera.zoom; this.scale = other.scale;
    this.camera.near = other.camera.near; this.camera.far = other.camera.far;
    this.camera.updateProjectionMatrix(); this.controls.update(); this.needsRender = true; this.following = false;
  }
  /** `keepView` leaves the camera where the user put it, for a rebuild of the model already shown. */
  setModel(group: THREE.Group, keepView = false, frame?: THREE.Box3, firstBuild = false, stance?: Stance): MeshInfo[] {
    this.settle();
    const old = keepView ? this.faceMeshes() : null;
    const previous = keepView && !this.bounds.isEmpty() ? this.bounds.getSize(new THREE.Vector3()).length() : 0;
    const before = previous ? this.shapes() : [];
    this.disposeModel(); this.identity = group.userData.previewIdentity; this.model.add(group); group.updateMatrixWorld(true);
    const outlines = new Map<THREE.BufferGeometry, THREE.EdgesGeometry>();
    const outlineMaterial = new THREE.LineBasicMaterial({ color: this.edgeColor, transparent: true, opacity: 0.68, depthWrite: false });
    group.traverse(object => {
      if (!(object instanceof THREE.Mesh)) return;
      object.castShadow = true;
      this.measurementFrames.set(object.uuid, object.matrixWorld.clone());
      object.userData.reviewKey = `mesh/${this.meshes.length}`;
      if (!object.name) object.name = tr(`部件 ${this.meshes.length + 1}`, `Part ${this.meshes.length + 1}`);
      let outline = outlines.get(object.geometry);
      if (!outline) { outline = new THREE.EdgesGeometry(object.geometry, 26); outlines.set(object.geometry, outline); }
      const line = new THREE.LineSegments(outline, outlineMaterial);
      line.raycast = () => {}; object.add(line); this.edges.push(line); this.meshes.push(object); this.originals.set(object.uuid, object.position.clone());
    });
    this.bounds.setFromObject(group); const size = this.bounds.getSize(new THREE.Vector3());
    if (!Number.isFinite(size.length()) || size.length() === 0) throw new Error(tr('模型没有可显示的有效几何', 'The model has no valid geometry to display'));
    this.frameGround(this.bounds);
    this.setOptions(this.options);
    const refit = !previous || size.length() > previous * 3 || size.length() < previous / 2;
    // Fit the finished geometry before starting growth. A later fit would settle the animation.
    if (refit) this.fit(stance, frame);
    const next = (old || firstBuild) ? this.faceMeshes() : null, small = (rows: FaceMesh[]) => rows.reduce((sum, row) => sum + row.positions.length / 3, 0) < 150_000 && rows.reduce((sum, row) => sum + row.faces.length, 0) < 2000;
    // The shape change writes into the live positions, so the comparison keeps its own.
    if (old && next && small(old) && small(next)) this.replaced = { before: old, after: next.map(row => ({ ...row, positions: Float32Array.from(row.positions) })) };
    if (before.length) {
      const change = this.replaced;
      let initial: Float32Array | undefined;
      if (change && change.before.length === 1 && change.after.length === 1 && change.after[0].faces.length > change.before[0].faces.length) {
        const a = plate(readFaces(change.before)), b = plate(readFaces(change.after));
        if (a && b && Math.abs(a.outer-b.outer)<0.0001) {
          const axis = b.rim.surface.axis.findIndex(v => Math.abs(v)>0.999999);
          const x=(axis+1)%3, y=(axis+2)%3;
          const oldHoles = [...a.ring, ...(a.bore ? [a.bore] : [])];
          const added = [...b.ring, ...(b.bore ? [b.bore] : [])].filter(h =>
            !oldHoles.some(o => Math.hypot(o.face.surface.center[x]-h.face.surface.center[x],o.face.surface.center[y]-h.face.surface.center[y])<0.0001));
          if (added.length && added.length<=128 && oldHoles.length+added.length===change.after[0].faces.length-3) {
            // Move both cap rims and cylinder walls together, including duplicate seam vertices.
            initial = Float32Array.from(change.after[0].positions);
            for (let i=0; i<initial.length; i+=3) {
              initial[i+axis] = a.rim.low[axis]+(initial[i+axis]-b.rim.low[axis])*a.thickness/b.thickness;
              for (const {face:{surface:{center,radius}}} of added) {
                if (Math.abs(Math.hypot(initial[i+x]-center[x],initial[i+y]-center[y])-radius)<0.0001) {
                  initial[i+x]=center[x]; initial[i+y]=center[y]; break;
                }
              }
            }
          }
        }
      }
      this.startMorph(before, refit ? 1 : size.length() / previous,initial);
    }
    else if (firstBuild) {
      const blank = next?.length === 1 && small(next) && next[0].faces.length === 3 ? plate(readFaces(next)) : null;
      if (blank) {
        const axis = blank.rim.surface.axis.findIndex(v => Math.abs(v)>0.999999);
        const from = Float32Array.from(next![0].positions);
        for (let i=axis; i<from.length; i+=3) from[i] = blank.rim.low[axis];
        this.startMorph(this.shapes(),1,from);
      } else this.grow();
    }
    this.needsRender = true;
    return this.meshes.map(mesh => {
      let parent: THREE.Object3D | null = mesh; let group: string | undefined, componentId: string | undefined;
      while (parent) {
        group ??= parent.userData.assembly_group;
        if (parent.userData.componentId) {
          componentId = parent.userData.componentId;
          group = parent.userData.assembly_group;
          mesh.userData.componentName = group;
          break;
        }
        parent = parent.parent;
      }
      const evidence = mesh.userData.step as StepEvidence | undefined;
      return { id: mesh.uuid, name: mesh.name, triangles: (mesh.geometry.index?.count ?? mesh.geometry.attributes.position?.count ?? 0) / 3, visible: mesh.visible, group, componentId, stepHash: evidence?.sourceHash, faceCount: evidence?.faces.length, units: evidence?.units };
    });
  }
  setOptions(options: ViewOptions) {
    const old = this.options;
    if (old.mode !== options.mode && old.edges === options.edges && old.grid === options.grid && old.ortho === options.ortho && old.section === options.section && old.sectionAxis === options.sectionAxis && old.explode === options.explode) {
      if (this.region.size) this.select(null);
      this.options = options;
      return;
    }
    this.stopAssembly?.();
    const wasOrtho = this.options.ortho; this.options = options;
    this.grid.visible = options.grid && !this.bounds.isEmpty(); this.edges.forEach(e => e.visible = options.edges);
    if (wasOrtho !== options.ortho) { this.setProjection(options.ortho); this.controls.update(); }
    if (!this.bounds.isEmpty()) {
      const center = this.bounds.getCenter(new THREE.Vector3()), size = this.bounds.getSize(new THREE.Vector3());
      const axis = options.sectionAxis ?? 'z', normal = new THREE.Vector3();
      normal[axis] = -1;
      this.renderer.clippingPlanes = options.section < 100 ? [new THREE.Plane(normal, this.bounds.min[axis] + size[axis] * options.section / 100)] : [];
      explodeMeshes(this.meshes, this.originals, center, size.length() * options.explode / 180);
    }
    if (!this.region.size || old.explode !== options.explode) this.select(null);
    this.resize();
  }
  setVisible(id: string, visible: boolean) { const m = this.meshes.find(m => m.uuid === id); if (m) m.visible = visible; this.needsRender = true; this.select(null); }
  /** Keep the visible height at the target when switching projection. */
  private setProjection(ortho: boolean) {
    const old = this.camera;
    if (ortho === (old instanceof THREE.OrthographicCamera)) return;
    const aspect = Math.max(this.host.clientWidth, 1) / Math.max(this.host.clientHeight, 1);
    const target = this.controls.target;
    const half = old.position.distanceTo(target) * halfFovTangent;
    const camera = ortho ? new THREE.OrthographicCamera(-half * aspect, half * aspect, half, -half, old.near, old.far)
      : new THREE.PerspectiveCamera(34, aspect, old.near, old.far);
    camera.position.copy(old.position); camera.up.copy(old.up); camera.quaternion.copy(old.quaternion);
    if (!ortho) camera.position.sub(target).setLength(this.orthoHalf() / halfFovTangent).add(target);
    this.camera = camera; this.controls.object = camera; this.applyOffset();
  }
  /** With no preset, fit the diagonal using the workbench projection preference. */
  fit(view?: StandardView | Stance, frame?: THREE.Box3) {
    cancelAnimationFrame(this.focusFrame);
    this.glide = undefined;
    if (this.growth) this.stepGrowth(1);
    if (this.blend) this.blend.still = true;
    const box = frame ?? new THREE.Box3().setFromObject(this.field.children.length ? this.field : this.model); if (box.isEmpty()) return;
    // Consume pending orbit/pan inertia before placing the eye, without moving the linked viewport.
    this.following = true;
    const damping = this.controls.enableDamping;
    this.controls.enableDamping = false; this.controls.update(); this.controls.enableDamping = damping;
    this.following = false;
    this.setProjection(view === 'iso' || this.options.ortho);
    const center = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3());
    const { width, height, left, right, top, bottom, scale } = coveredArea(this.host, () => false), aspect = width / height; this.scale = scale;
    const radius = size.length() * 0.5, stance = typeof view === 'object' ? view : undefined;
    if (stance) center.addScaledVector(new THREE.Vector3(...stance.pan), radius);
    const direction = typeof view === 'object' ? new THREE.Vector3(...view.direction).normalize() : viewDirection(view ?? 'iso');
    const ortho = this.camera instanceof THREE.OrthographicCamera;
    const distance = stance ? radius * scale * fitDistance * stance.zoom
      : fitBox(size, direction, (width - left - right) / height, (height - top - bottom) / height, ortho);
    const zoom = stance?.zoom ?? distance / (radius * scale * 1.3);
    // OrbitControls clamps polar angles to 1e-6. Approach both poles from −Y to keep +X screen-right.
    if (!direction.x && !direction.y) direction.set(0, -1e-6, direction.z).normalize();
    this.camera.position.copy(center).addScaledVector(direction, ortho ? radius * 4 : distance); this.camera.near = Math.max(0.001, distance / 10000); this.camera.far = Math.max(radius, distance) * 100;
    if (this.camera instanceof THREE.OrthographicCamera) { const half = radius * scale * 1.3; this.camera.left = -half * aspect; this.camera.right = half * aspect; this.camera.top = half; this.camera.bottom = -half; this.camera.zoom = 1 / zoom; }
    this.offset = { x: (right - left) / 2, y: (bottom - top) / 2 }; this.applyOffset(); this.controls.target.copy(center); this.controls.update();
    this.refresh();
    if (this.glide) this.stepGlide(1);
  }
  snapshot() { this.settle(); this.renderer.render(this.scene, this.camera); return this.renderer.domElement.toDataURL('image/png'); }
  /** Mesh export of the visible parts in studio coordinates (Z-up, mm) at their unexploded placement; GLB is rotated back to glTF Y-up. Edges, section and highlights are not exported. */
  async exportModel(format: 'glb' | 'stl' | 'obj'): Promise<Blob> {
    this.settle();
    const root = new THREE.Group(), placement = new THREE.Matrix4();
    for (const mesh of this.meshes) {
      let shown = true; for (let o: THREE.Object3D | null = mesh; o; o = o.parent) shown = shown && o.visible;
      if (!shown) continue;
      mesh.parent?.updateWorldMatrix(true, false);
      placement.compose(this.originals.get(mesh.uuid) ?? mesh.position, mesh.quaternion, mesh.scale).premultiply(mesh.parent?.matrixWorld ?? new THREE.Matrix4());
      const part = new THREE.Mesh(mesh.geometry, mesh.material); part.name = mesh.name; placement.decompose(part.position, part.quaternion, part.scale); root.add(part);
    }
    if (!root.children.length) throw new Error(tr('没有可见的网格可导出', 'No visible meshes to export'));
    if (format === 'glb') {
      const { GLTFExporter } = await import('three/addons/exporters/GLTFExporter.js'); root.rotation.x = -Math.PI / 2; root.updateMatrixWorld(true);
      return new Blob([await new GLTFExporter().parseAsync(root, { binary: true }) as ArrayBuffer], { type: 'model/gltf-binary' });
    }
    root.updateMatrixWorld(true);
    if (format === 'stl') {
      const { STLExporter } = await import('three/addons/exporters/STLExporter.js'), view = new STLExporter().parse(root, { binary: true });
      return new Blob([view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer], { type: 'model/stl' });
    }
    const { OBJExporter } = await import('three/addons/exporters/OBJExporter.js');
    return new Blob([new OBJExporter().parse(root)], { type: 'text/plain' });
  }
  cameraState(): NonNullable<ViewportState['camera']> {
    return { position: [this.camera.position.x, this.camera.position.y, this.camera.position.z], target: [this.controls.target.x, this.controls.target.y, this.controls.target.z], projection: this.camera instanceof THREE.OrthographicCamera ? 'orthographic' : 'perspective' };
  }
  /** Follows the host's size; called directly by a page that is not painted. */
  resize() {
    this.needsRender = true;
    const width = Math.max(this.host.clientWidth, 1), height = Math.max(this.host.clientHeight, 1); this.renderer.setSize(width, height);
    if (this.camera instanceof THREE.PerspectiveCamera) this.camera.aspect = width / height;
    else { const half = (this.camera.top - this.camera.bottom) / 2; this.camera.left = -half * width / height; this.camera.right = half * width / height; }
    this.applyOffset(); this.refresh();
  }
  private frameGround(box: THREE.Box3) {
    this.grid.frame(box);
    const span = box.getSize(new THREE.Vector3()).length();
    const center = box.getCenter(this.key.target.position);
    this.key.position.set(.32, -.4, 1).multiplyScalar(2 * span).add(center);
    const camera = this.key.shadow.camera;
    Object.assign(camera, { left: -span, right: span, top: span, bottom: -span, near: span, far: 4 * span });
    camera.updateProjectionMatrix();
  }

  clearModel() { this.settle(); this.disposeModel(); this.onPick(null); this.bounds.makeEmpty(); this.grid.visible = false; this.renderer.clippingPlanes = []; this.needsRender = true; }
  private disposeGroup(group: THREE.Group) {
    group.traverse(o => { if (o instanceof THREE.Mesh || o instanceof THREE.LineSegments) { o.geometry.dispose(); (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => m.dispose()); } });
  }
  private disposeModel() {
    this.cancelRegion(); this.region.clear();
    cancelAnimationFrame(this.focusFrame); this.stopAssembly?.();
    this.clearMarks(); this.showing = undefined; this.shown = 0; this.starts.clear(); this.replaced = undefined;
    this.clearHighlight(); this.disposeGroup(this.model);
    this.model.clear(); this.meshes = []; this.edges = []; this.originals.clear(); this.measurementFrames.clear(); this.identity = undefined;
  }
  dispose() { this.settle(); this.disposed = true; cancelAnimationFrame(this.frameId); this.observer.disconnect(); this.controls.dispose(); this.disposeModel(); this.scene.environment?.dispose(); this.key.dispose(); this.ground.material.dispose(); this.grid.dispose(); this.disposeGroup(this.field); this.renderer.dispose(); this.renderer.domElement.removeEventListener('pointerdown', this.pointerDown, true); this.renderer.domElement.removeEventListener('pointermove', this.dragRegion); this.renderer.domElement.removeEventListener('lostpointercapture', this.cancelRegion); this.renderer.domElement.removeEventListener('pointerup', this.pointerUp); this.renderer.domElement.remove(); }
}
