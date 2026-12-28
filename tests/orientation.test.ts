/** Workbench view presets and their on-screen axis projections. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Box3, Euler, Group, OrthographicCamera, PerspectiveCamera, Quaternion, Vector3 } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { setLangResolver } from '../shared/i18n';
import { atIso, projectAxes, viewDirection } from '../src/scene/orientation';
import { CadRenderer, fitBox } from '../src/scene/renderer';

const frame = new Box3(new Vector3(10, -70, 5), new Vector3(210, -30, 25));
const center = frame.getCenter(new Vector3());

// Exercise the production fitter and OrbitControls without a WebGL canvas.
function viewport(ortho = false, bounds = frame): CadRenderer {
  const camera = new PerspectiveCamera(34, 2);
  camera.position.set(140, -180, 140);
  camera.up.set(0, 0, 1);
  const controls = new OrbitControls(camera);
  controls.enableDamping = true;
  const host = { clientWidth: 800, clientHeight: 400, closest: () => null, getBoundingClientRect: () => ({ width: 800, height: 400 }) };
  return Object.assign(Object.create(CadRenderer.prototype), { host, camera, controls, options: { ortho }, bounds, field: new Group(), offset: { x: 0, y: 0 } });
}

const cube = new Box3(new Vector3(-50, -50, -50), new Vector3(50, 50, 50));

function visibleHalf({ camera, controls }: CadRenderer) {
  const depth = camera instanceof PerspectiveCamera ? camera.position.distanceTo(controls.target) : 1;
  return depth / camera.projectionMatrix.elements[5];
}

test.before(() => { globalThis.cancelAnimationFrame = () => {}; });
test.after(() => { Reflect.deleteProperty(globalThis, 'cancelAnimationFrame'); });

test('six signed buttons look from the named side toward the actual centre, keeping Z up on side views', () => {
  const views = [
    ['right', '+X', 1, 0, 0], ['left', '−X', -1, 0, 0],
    ['back', '+Y', 0, 1, 0], ['front', '−Y', 0, -1, 0],
    ['top', '+Z', 0, 0, 1], ['bottom', '−Z', 0, 0, -1],
  ] as const;
  for (const ortho of [false, true]) {
    const engine = viewport(ortho);
    for (const [view, sign, x, y, z] of views) {
      engine.fit(view, frame);
      engine.controls.update();
      const { camera, controls } = engine;
      assert.equal(camera instanceof OrthographicCamera, ortho);
      assert.ok(controls.target.equals(center));
      assert.ok(camera.position.clone().sub(center).normalize().distanceTo(new Vector3(x, y, z)) < 2e-6);
      assert.ok(Number.isFinite(camera.zoom) && camera.zoom > 0);
      const axes = projectAxes(camera.quaternion);
      const nearest = axes.find(p => p.depth > .999999);
      assert.equal(nearest?.view, view);
      assert.equal(nearest?.sign, sign);
      assert.ok(nearest?.label.includes(`从 ${sign} 看向模型中心`));
      if (z) {
        assert.ok(axes.find(p => p.sign === '+X')!.x > 41);
        assert.ok(axes.find(p => p.sign === '+Y')!.y * z < -41);
      } else assert.ok(axes.find(p => p.sign === '+Z')!.y < -41);
    }
  }
});

test('both exact Z poles fit all corners without a tilted basis', () => {
  for (const view of ['top', 'bottom'] as const) {
    const size = frame.getSize(new Vector3());
    assert.equal(fitBox(size, viewDirection(view), 2, 1, true), 62.5);
    assert.ok(fitBox(size, viewDirection(view), 2, 1, false) > 200);
  }
});

test('explicit ISO gives equal projected lengths across depths, then another preset restores perspective', () => {
  const engine = viewport();
  engine.fit('iso', frame);
  const camera = engine.camera;
  assert.ok(camera instanceof OrthographicCamera);
  assert.ok(atIso(camera.quaternion));
  camera.updateMatrixWorld();
  const lengths = [];
  for (const origin of [center, frame.min]) {
    const start = origin.clone().project(camera);
    for (const axis of ['right', 'back', 'top'] as const) {
      const delta = origin.clone().add(viewDirection(axis)).project(camera).sub(start);
      lengths.push(Math.hypot(delta.x * 800, delta.y * 400));
    }
  }
  assert.ok(lengths[0] > 0 && Math.max(...lengths) - Math.min(...lengths) < 1e-10);
  const peer = viewport();
  peer.look(engine);
  assert.equal(peer.cameraState().projection, 'orthographic');
  assert.ok(peer.camera.position.distanceTo(camera.position) < 1e-10);
  assert.ok(peer.controls.target.equals(center));
  assert.ok(peer.camera.projectionMatrix.equals(camera.projectionMatrix));
  engine.fit('front', frame);
  assert.equal(engine.cameraState().projection, 'perspective');
});

test('restoring ISO with either projection preference preserves target scale and keeps the cube in view', () => {
  for (const ortho of [false, true]) {
    const source = viewport(ortho, cube), restored = viewport(ortho, cube);
    source.fit('iso', cube);
    const half = visibleHalf(source);
    restored.fit(source.stance()!, cube);
    assert.equal(restored.camera instanceof OrthographicCamera, ortho);
    assert.ok(Math.abs(visibleHalf(restored) - half) < 1e-9, `half-height changed from ${half} to ${visibleHalf(restored)}`);
    restored.camera.updateMatrixWorld();
    for (const x of [-50, 50]) for (const y of [-50, 50]) for (const z of [-50, 50]) {
      const point = new Vector3(x, y, z).project(restored.camera);
      assert.ok(Math.max(Math.abs(point.x), Math.abs(point.y), Math.abs(point.z)) <= 1);
    }
  }
});

test('turning to a hidden face starts from the zoomed ISO scale and never overshoots the final framing', t => {
  t.mock.method(performance, 'now', () => 0);
  let next!: FrameRequestCallback;
  Object.assign(globalThis, {
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (callback: FrameRequestCallback) => { next = callback; return 1; },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
    Reflect.deleteProperty(globalThis, 'matchMedia');
  });
  const engine = viewport(false, cube);
  engine.fit('iso', cube);
  engine.camera.zoom *= 4;
  engine.camera.updateProjectionMatrix();
  const initial = visibleHalf(engine);
  const face = new Box3(new Vector3(-5, 50, -5), new Vector3(5, 50, 5));
  engine['focusBox'](face, viewDirection('back'));
  assert.equal(engine.cameraState().projection, 'perspective');
  assert.ok(Math.abs(visibleHalf(engine) - initial) < 1e-9);
  let previous = initial;
  for (const time of [16, 32, 64, 170, 340]) {
    next(time);
    const half = visibleHalf(engine);
    assert.ok(half >= previous, `half-height reversed from ${previous} to ${half}`);
    previous = half;
  }
  assert.ok(previous > initial && previous < 2 * initial);
  assert.ok(engine.controls.target.equals(face.getCenter(new Vector3())));
  const eye = engine.camera.position.clone().sub(engine.controls.target).normalize();
  assert.ok(eye.distanceTo(viewDirection('back')) < 1e-9);
});

test('projected spokes follow the camera, with separate targets even at a pole or diagonal', () => {
  for (let yaw = 0; yaw < 360; yaw += 15) for (let pitch = 0; pitch <= 180; pitch += 15) {
    const q = new Quaternion().setFromEuler(new Euler(pitch * Math.PI / 180, 0, yaw * Math.PI / 180, 'ZXY'));
    const points = projectAxes(q);
    for (const p of points) {
      const world = new Vector3(p.x / 42, -p.y / 42, p.depth).applyQuaternion(q);
      assert.ok(world.distanceTo(viewDirection(p.view)) < 1e-10);
      assert.ok(Math.max(Math.abs(p.left), Math.abs(p.top)) <= 46);
      for (const other of points) if (other !== p) assert.ok(Math.hypot(p.left - other.left, p.top - other.top) >= 24);
    }
  }
});

test('English direction labels describe the eye position, including the negative front axis', t => {
  setLangResolver(() => 'en');
  t.after(() => setLangResolver(() => 'zh'));
  const front = projectAxes(new Quaternion()).find(p => p.view === 'front');
  assert.equal(front?.label, 'Front view · Look from −Y toward the model center');
});
