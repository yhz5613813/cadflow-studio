import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { CadInspectionJob } from '../shared/cad-inspections';
import { inspectionReadings } from '../src/scene/measurements';

// The inspector imports styles through its view components. No DOM is needed for the request.
const hooks = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', shortCircuit: true, source: '' } : next(url, context);
  },
});
const { automaticChecks, legacyInspection } = await import('../src/components/PartInspector');
hooks.deregister();

const row = '孔距 · 45 mm';
const request = { kind: 'axis_distance', confirmed: true, a: 1, b: 0, target: 45, tolerance: 0.0001, evidence: row, toleranceSource: row };
const rows = new Set([row]);
const path = 'plate.step';
const faces = ['pin', 'mount'].map((anchor, face) => ({ face, anchor, surface: 'GeomAbs_Cylinder', bbox_mm: null }));
function priorJob(): CadInspectionJob {
  return {
    id: 'prior', state: 'succeeded', source: { path, sha256: 'old' }, createdAt: '', outputPath: '', log: '',
    result: {
      schema_version: 1, method: 'occt-brep-v1', source: { name: path, sha256: 'old', input_units: ['mm'] },
      units: { length: 'mm', area: 'mm2', volume: 'mm3' },
      summary: { valid_brep: true, solid_count: 1, material_valid: true, raw_solid_volume_sum_mm3: null,
        material_volume_mm3: null, overlap_volume_mm3: null, surface_area_mm2: null, surface_area_basis: 'input-brep',
        centroid_mm: null, bbox_mm: null, bodies: [], warnings: [] },
      features: { faces, checks: [{ request, status: 'pass', binding: 'unique', face: 1, actual: 45, target: 45, unit: 'mm' }] },
    },
  };
}

test('automatic recheck carries both measured anchors only from the corresponding STEP', () => {
  const prior = priorJob();
  const mismatch = priorJob();
  mismatch.source.sha256 = 'other';
  const unrelated = priorJob();
  unrelated.source.path = 'other.step';
  assert.equal(automaticChecks([mismatch, unrelated], path, 'new', rows), undefined);
  assert.equal(automaticChecks([prior], path, 'old', rows), undefined);
  assert.equal(automaticChecks([prior], path, 'new', new Set()), undefined);
  assert.deepEqual(automaticChecks([prior], path, 'new', rows), [
    { ...request, a: Number.MAX_SAFE_INTEGER, b: Number.MAX_SAFE_INTEGER,
      expect: { run: 'prior', sha256: 'old', anchors: { a: 'mount', b: 'pin' } } },
  ]);
});

test('unresolved selection keeps its reason and cannot seed another check from stale face numbers', () => {
  const job = priorJob();
  const reason = 'No matching anchor for a';
  job.result!.features!.checks = [{ request, status: 'unknown', target: 45, reason }];
  const reading = inspectionReadings(job, 'old').get(row);
  assert.equal(reading?.reason, reason);
  assert.equal(reading?.ok, undefined);
  assert.equal(automaticChecks([job], path, 'new', rows), undefined);
  // A first measurement on an ambiguous subject can have a value and face but no binding.
  job.result!.features!.checks = [{ request, status: 'unknown', target: 45, face: 1, actual: 45, unit: 'mm' }];
  assert.equal(automaticChecks([job], path, 'new', rows), undefined);
  job.result!.features!.checks = [{ request: { ...request, kind: 'diameter', b: undefined }, status: 'pass',
    binding: 'uniform', target: 45, face: 1, actual: 45, unit: 'mm' }];
  assert.equal(automaticChecks([job], path, 'new', rows), undefined);
});

test('failed intermediate and missing anchors do not mask the last bound check', () => {
  const failed = priorJob(), incomplete = priorJob(), original = priorJob();
  failed.id = 'failed';
  failed.result!.features!.checks = [{ request: { ...request, expect: { anchors: { a: null, b: null } } },
    status: 'unknown', target: 45 }];
  incomplete.id = 'incomplete';
  incomplete.result!.features!.faces = faces.map(f => ({ ...f, anchor: null }));
  const retry = automaticChecks([failed, incomplete, original], path, 'recovered', rows);
  assert.equal(retry?.[0].expect.run, original.id);
  assert.equal(retry?.[0].confirmed, true);
  assert.deepEqual(retry?.[0].expect.anchors, { a: 'mount', b: 'pin' });
});

test('ordinary measurements cannot seed rechecks even with matching text and geometry', () => {
  for (const confirmed of [false, undefined]) {
    const job = priorJob();
    job.result!.features!.checks[0].request = { ...request, confirmed };
    assert.equal(automaticChecks([job], path, 'new', rows), undefined);
  }
});

test('only a fresh matching pin allows a same-file confirmed measurement to recover missing binding', () => {
  const job = priorJob();
  const pin = { run: job.id, sha256: job.source.sha256, count: 1 };
  assert.equal(legacyInspection(pin, job, path, rows), undefined);
  delete job.result!.features!.checks[0].binding;
  assert.equal(legacyInspection({ ...pin, count: 2 }, job, path, rows), undefined);
  assert.equal(legacyInspection(pin, { ...job, stale: true }, path, rows), undefined);
  assert.equal(legacyInspection(pin, job, 'other.step', rows), undefined);
  const legacy = legacyInspection(pin, job, path, rows);
  assert.equal(legacy, job);
  const retry = automaticChecks([job], path, 'old', rows, legacy)?.[0];
  assert.deepEqual(retry?.expect.anchors, { a: 'mount', b: 'pin' });
  assert.notEqual(retry?.a, request.a);
  assert.notEqual(retry?.b, request.b);
  delete job.result!.features!.checks[0].face;
  assert.equal(automaticChecks([job], path, 'old', rows, legacy), undefined);
  const older = priorJob();
  older.id = 'bound';
  older.source.sha256 = older.result!.source.sha256 = 'earlier';
  assert.equal(automaticChecks([job, older], path, 'old', rows, legacy)?.[0].expect.run, 'bound');
});
