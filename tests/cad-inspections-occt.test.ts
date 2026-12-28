import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { cadInspectionRoutes } from '../server/cad-inspections.js';
import { History } from '../server/history.js';
import { jsonWrite, Store } from '../server/storage.js';
import type { CadInspectionJob, CadInspectionResult } from '../shared/cad-inspections.js';

// Absolute executable with the same CadFlow and OCCT imports as the inspection runtime.
const python = process.env.STUDIO_CAD_INSPECTION_TEST_PYTHON;
const makeSteps = `
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer
for name, holes in [("single", [(15, 6)]), ("wrong", [(15, 9), (60, 6)]),
                    ("current", [(15, 6), (60, 6)]), ("before", [(30, 6), (60, 6)])]:
    plate = BRepPrimAPI_MakeBox(80, 40, 8).Shape()
    for x, diameter in holes:
        axis = gp_Ax2(gp_Pnt(x, 20, -1), gp_Dir(0, 0, 1))
        tool = BRepPrimAPI_MakeCylinder(axis, diameter / 2, 10).Shape()
        plate = BRepAlgoAPI_Cut(plate, tool).Shape()
    writer = STEPControl_Writer()
    assert writer.Transfer(plate, STEPControl_AsIs) == IFSelect_RetDone
    assert writer.Write(name + ".step") == IFSelect_RetDone
`;

function bore(report: CadInspectionResult, x: number) {
  const matches = report.features!.faces.filter(f => f.bore_candidate && f.origin_mm?.[0] === x && f.origin_mm[1] === 20);
  assert.equal(matches.length, 1);
  return matches[0].face;
}

test('real CAD inspection HTTP binds bores, refuses a free ray as pitch and measures a relocated hole',
  { skip: !python, timeout: 180_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-http-occt-'));
    const store = new Store(root);
    await store.init();
    const project = await store.createProject('OCCT inspection');
    const workspace = store.workspace(project.id);
    const app = express();
    app.use(express.json());
    const routes = cadInspectionRoutes(app, store, new History(store));
    const errors: express.ErrorRequestHandler = (error, _request, response, _next) => {
      response.status(error.status || 500).json({ error: error.message });
    };
    app.use(errors);
    const server = app.listen(0, '127.0.0.1');
    t.after(async () => {
      await routes.dispose();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(root, { recursive: true, force: true });
    });
    await once(server, 'listening');
    await jsonWrite(path.join(root, 'parametric-runtime.json'), { python });
    execFileSync(python!, ['-c', makeSteps], { cwd: workspace });
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/projects/' + project.id + '/cad-inspections';
    const digest = async (file: string) => createHash('sha256').update(await fs.readFile(path.join(workspace, file))).digest('hex');
    const post = (file: string, extra: object) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: { path: file }, checks: [], ...extra }) });
    async function inspect(file: string, extra = {}) {
      const response = await post(file, extra);
      const start = await response.json();
      assert.equal(response.status, 202, JSON.stringify(start));
      const endpoint = url + '/' + start.id;
      for (;;) {
        const read = await fetch(endpoint);
        const job: CadInspectionJob = await read.json();
        assert.equal(read.status, 200, JSON.stringify(job));
        if (job.state !== 'running' && job.state !== 'queued') {
          assert.equal(job.state, 'succeeded', job.error + '\n' + job.log);
          assert.equal(job.stale, false);
          assert.equal(job.source.sha256, await digest(file));
          assert.equal(job.result?.source.sha256, job.source.sha256);
          assert.ok(job.result?.summary.material_valid);
          return { job, report: job.result, endpoint };
        }
        await delay(100, undefined, { signal: t.signal });
      }
    }

    // Each inspection holds the project write lock until the job settles.
    const single = await inspect('single.step');
    const wrong = await inspect('wrong.step');
    const current = await inspect('current.step');
    const row = '安装孔 · 直径 6 mm';
    const located = '安装孔 · 直径 6 mm【轴过点 15,20,0】';
    const confirmed = (a: number, evidence: string, target = 6) =>
      ({ kind: 'diameter', confirmed: true, a, target, tolerance: 0.0001, evidence, toleranceSource: evidence });
    const other = bore(wrong.report, 60);
    const top = wrong.report.features!.faces.find(f => f.surface === 'GeomAbs_Plane' && f.bbox_mm?.min[2] === 8);
    assert.ok(top);
    const previous = { baseline: { path: 'before.step' }, expected_baseline_hash: await digest('before.step') };
    const candidate = { expected_source_hash: current.report.source.sha256 };
    const badSource = await post('current.step', { expected_source_hash: wrong.report.source.sha256 });
    const badBaseline = await post('current.step', { ...candidate, ...previous, expected_baseline_hash: wrong.report.source.sha256 });
    assert.equal(badSource.status, 409);
    assert.match(await badSource.text(), /STEP 模型已更新|STEP model was updated/);
    assert.equal(badBaseline.status, 409);
    assert.match(await badBaseline.text(), /对照 STEP 已变化|baseline STEP has changed/);
    t.diagnostic('Mismatched source and baseline each returned HTTP 409');

    const unique = await inspect('single.step', { expected_source_hash: single.report.source.sha256,
      checks: [confirmed(bore(single.report, 15), row)] });
    const invalid = await inspect('wrong.step', { expected_source_hash: wrong.report.source.sha256, checks: [
      confirmed(other, row), confirmed(other, located), confirmed(bore(wrong.report, 15), located),
      { ...confirmed(top.face, '孔距 45 mm', 45), kind: 'profile', origin: [30, 5, 53], direction: [0, 0, -1] },
    ] });
    const moved = await inspect('current.step', { ...candidate, ...previous, checks: [
      { ...confirmed(bore(current.report, 15), located), role: 'target' },
      { ...confirmed(bore(current.report, 60), '定位孔 · 直径 6 mm【轴过点 60,20,0】'), role: 'protected' },
    ] });
    const observations = (report: CadInspectionResult) => report.features!.checks.map(c => [c.face, c.actual, c.status, c.binding]);
    t.diagnostic(JSON.stringify({ single: observations(unique.report), wrong: observations(invalid.report), moved: observations(moved.report) }));
    assert.deepEqual(observations(unique.report), [[bore(single.report, 15), 6, 'pass', 'unique']]);
    assert.deepEqual(observations(invalid.report), [
      [other, 6, 'unknown', undefined], [other, 6, 'unknown', undefined],
      [bore(wrong.report, 15), 9, 'fail', 'located'], [top.face, 45, 'unknown', undefined],
    ]);
    assert.deepEqual(observations(moved.report), [
      [bore(current.report, 15), 6, 'pass', 'located'], [bore(current.report, 60), 6, 'pass', 'located'],
    ]);
    assert.deepEqual(moved.report.features!.checks.map(c => c.request.role), ['target', 'protected']);
    assert.equal(moved.report.baseline?.sha256, previous.expected_baseline_hash);
    const diff = moved.report.comparison!;
    assert.equal(diff.status, 'succeeded', JSON.stringify(diff.warnings));
    assert.ok(diff.boolean_valid && diff.volume_balance_valid);
    assert.ok(Math.abs(diff.volume_delta_mm3!) < 1e-8);
    for (const [direction, x] of [['missing', 15], ['excess', 30]] as const) {
      const volume = diff[`${direction}_volume_mm3`]!;
      const box = diff[`${direction}_bbox_mm`]!;
      t.diagnostic(JSON.stringify({ direction, volume, box }));
      assert.ok(Math.abs(volume - 72 * Math.PI) < 1e-8);
      assert.deepEqual(box.min, [x - 3, 17, 0]);
      assert.deepEqual(box.max, [x + 3, 23, 8]);
      const file = diff.exported_files[`${direction}_material`]!;
      assert.equal(await digest(path.join(moved.job.outputPath, file)), diff.artifact_sha256[file]);
    }
    await fs.copyFile(path.join(workspace, 'wrong.step'), path.join(workspace, 'before.step'));
    const stale: CadInspectionJob = await (await fetch(moved.endpoint)).json();
    assert.equal(stale.stale, true);
    assert.deepEqual(stale.staleInputs, ['baseline']);
  });
