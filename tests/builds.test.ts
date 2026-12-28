import { sourceParameters, withSourceValues } from '../shared/source-parameters.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Store, inside, jsonWrite } from '../server/storage.js';
import { History } from '../server/history.js';
import { Builds } from '../server/builds.js';
import { Events } from '../server/events.js';
import { Runtime } from '../server/runtime.js';
import { createApp } from '../server/app.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runProcess } from '../server/process.js';
const python = process.env.STUDIO_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
async function fixture() {
  const base = path.resolve('.studio/test-runs'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'builds-')), store = new Store(root); await store.init(); const project = await store.createProject('构建验收');
  await jsonWrite(path.join(root, 'runtime.json'), { executable: python });
  const history = new History(store), builds = new Builds(store, history, new Events()), workspace = store.workspace(project.id);
  return { root, store, history, builds, workspace, id: project.id, cleanup: async () => { await builds.dispose(); assert(inside(base, root)); await fs.rm(root, { recursive: true, force: true }); } };
}
async function finish(builds: Builds, id: string, run: string) {
  const until = Date.now() + 30000;
  while (Date.now() < until) { const value = await builds.read(id, run); if (!['preparing', 'running'].includes(value.state)) return value; await new Promise(r => setTimeout(r, 100)); }
  throw new Error('build did not finish');
}
test('first build advertises controls before publication and rebuilds the edited driving values together', async () => {
  const f = await fixture();
  try {
    const source = [
      'from pathlib import Path', '# ---- params: dimensions ----',
      'WIDTH = 25.0 # ui: slider(10, 80, step=0.5, unit="mm", label="宽度")',
      'HEIGHT = 4.0 # 高度', 'AREA = WIDTH * HEIGHT',
      'Path("body.step").write_text("#1=MANIFOLD_SOLID_BREP(%s)" % AREA)', '',
    ].join('\n');
    const first = await f.builds.start(f.id, 'body.py', null, undefined, 'cadflow', source);
    assert.deepEqual(first.edits?.map(e => [e.name, e.to, e.min, e.max]), [
      ['WIDTH', 25, 10, 80], ['HEIGHT', 4, undefined, undefined],
    ]);
    assert.equal(first.edits?.[0].step, 0.5);
    const entry = path.join(f.workspace, 'body.py');
    await assert.rejects(fs.access(entry), { code: 'ENOENT' });
    assert.equal((await finish(f.builds, f.id, first.id)).state, 'succeeded');
    await f.builds.publish(f.id, first.id);
    const saved = await fs.readFile(entry, 'utf8');
    const candidate = withSourceValues(saved, { WIDTH: 32.5, HEIGHT: 8 });
    const next = await f.builds.start(f.id, 'body.py', saved, undefined, 'cadflow', candidate);
    assert.deepEqual(next.edits?.map(e => [e.name, e.from, e.to]), [['WIDTH',25,32.5], ['HEIGHT',4,8]]);
    assert.equal((await finish(f.builds, f.id, next.id)).state, 'succeeded');
    await f.builds.publish(f.id, next.id);
    assert.match(await fs.readFile(path.join(f.workspace, 'body.step'), 'utf8'), /BREP\(260.0\)/);
    assert.deepEqual(sourceParameters(await fs.readFile(entry, 'utf8')).map(p => [p.name,p.value,p.step]),
      [['WIDTH',32.5,0.5], ['HEIGHT',8,undefined]]);
    assert.equal((await f.history.publications(f.id)).length, 2);
  } finally { await f.cleanup(); }
});
test('local edits build only the verified input and reject stale, shared and out-of-range edits', async () => {
  const f = await fixture();
  try {
    const source = ['from pathlib import Path', '# ---- params: plate ----', 'R = 5.0 # ui: slider(2, 10)', 'T = 4',
      '# ---- feature: notch ----', 'notch = (R, T)', '# ---- feature: base ----', 'thickness = T # R is unrelated',
      'Path("dims.txt").write_text(str((notch, thickness)))', ''].join('\n');
    await fs.writeFile(path.join(f.workspace,'plate.py'), source);
    await assert.rejects(f.builds.start(f.id,'plate.py', source.trimEnd()), /换行符.*LF/);
    const revision = await f.history.publish(f.id, { requestId: 'plate', primarySource: 'plate.py', sources: ['plate.py'], archive: 'builds/plate' },
      new Map([['plate.step', Buffer.from('step')]]), null);
    const edit = { revision: revision.id, line: 5, name: 'R', from: 5, to: 6 };
    const start = (parameterEdit: typeof edit) => f.builds.start(f.id, 'plate.py', source, undefined, 'cadflow', undefined, { baseRevision: revision.id, parameterEdit });
    await assert.rejects(start({ ...edit, revision: 'old' }), /版本已变化/);
    await assert.rejects(start({ ...edit, name: 'T', from: 4 }), /参数共享/);
    await assert.rejects(start({ ...edit, to: 12 }), /超出参数范围/);
    const run = await finish(f.builds, f.id, (await start(edit)).id);
    assert.equal(run.state, 'succeeded', run.log);
    assert.deepEqual(run.edits?.map(e => [e.name,e.from,e.to]), [['R',5,6]]);
    assert.equal((await f.builds.file(f.id, run.id, 'dims.txt')).toString(), '((6.0, 4), 4)');
    assert.equal(await fs.readFile(path.join(f.workspace,'plate.py'),'utf8'), source);
  } finally { await f.cleanup(); }
});
test('shared parameter edits require the exact published feature lines and change only the pinned candidate', async () => {
  const f = await fixture(), { app, builds } = await createApp(f.root), server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/${f.id}`;
  const post = (body: object) => fetch(url + '/builds', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const source = 'body.py', file = path.join(f.workspace, source);
    const saved = ['from pathlib import Path', '# ---- params: Dimensions ----', 'pitch = 4.0 # ui: slider(2, 10)', 'wall = 2',
      '# ---- feature: rib ----', 'left = pitch + pitch', '# ---- feature: wall ----', 'width = wall # pitch',
      '# ---- feature: rib ----', 'right = pitch * 3', '# ---- feature: end ----', 'end = pitch + width',
      'Path("dims.txt").write_text(str((left, width, right, end)))'].join('\r\n');
    await fs.writeFile(file, saved);
    const { id } = await f.history.publish(f.id, { requestId: 'body', primarySource: source, sources: [source], archive: 'builds/body' },
      new Map([['body.step', Buffer.from('step')]]), null);
    const view = await (await fetch(url + '/publications/' + id + '/features')).json();
    const [pitch, wall] = view.parameterLinks;
    assert.equal(view.primarySource, source);
    assert.deepEqual(pitch.affectedLines, [5, 9, 11]);
    assert.equal(wall.affectedLines, undefined);
    const edit = { revision: view.revision, name: pitch.name, from: pitch.value, to: 6.5, line: 9, affectedLines: [...pitch.affectedLines].reverse() };
    const body = { source, partId: (await f.store.project(f.id)).partId, baseRevision: id,
      expectedSourceHash: createHash('sha256').update(saved).digest('hex'), parameterEdit: edit };
    for (const affectedLines of [null, '5,9,11', [], [9], [5, '9', 11]])
      assert.equal((await post({ ...body, parameterEdit: { ...edit, affectedLines } })).status, 400);
    for (const extra of [{ affectedLines: undefined }, { affectedLines: [5, 9] }, { affectedLines: [5, 9, 9, 11] },
      { affectedLines: [5, 7, 9, 11] }, { affectedLines: [5, 7, 9] }, { line: 7 }, { from: 3 }, { revision: 'old' }])
      assert.equal((await post({ ...body, parameterEdit: { ...edit, ...extra } })).status, 409);
    assert.equal((await post({ ...body, parameterEdit: { ...edit, to: 11 } })).status, 400);
    assert.equal((await post({ ...body, candidate: saved })).status, 400);
    const changed = saved.replace('width = wall', 'width = pitch');
    await fs.writeFile(file, changed);
    assert.equal((await post(body)).status, 412);
    assert.equal((await post({ ...body, expectedSourceHash: createHash('sha256').update(changed).digest('hex') })).status, 409);
    assert.deepEqual(await builds.list(f.id), []);
    await fs.writeFile(file, saved);
    const response = await post(body);
    assert.equal(response.status, 202);
    const run = await finish(builds, f.id, (await response.json()).id);
    assert.equal(run.state, 'succeeded', run.log);
    assert.equal(run.candidateHash, createHash('sha256').update(saved.replace('4.0', '6.5')).digest('hex'));
    assert.equal((await builds.file(f.id, run.id, 'dims.txt')).toString(), '(13.0, 2, 19.5, 8.5)');
    assert.equal(await fs.readFile(file, 'utf8'), saved);
  } finally { await builds.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await f.cleanup(); }
});
test('a direct keyword value stays editable despite other keyword labels, attributes and a parser warning', async () => {
  const f = await fixture();
  try {
    const source = ['from pathlib import Path', 'from types import SimpleNamespace', 'from typing import TYPE_CHECKING',
      'if TYPE_CHECKING: from OCP.gp import gp_Pnt', 'caption = "section\\q"',
      '# ---- params: stock ----', 'radius = 4.0', '# ---- feature: boss ----', 'boss = SimpleNamespace(radius=radius)',
      '# ---- feature: blend ----', 'blend = SimpleNamespace(radius = 2.0)',
      'Path("dims.txt").write_text(str((boss.radius, blend.radius)))'].join('\n');
    await fs.writeFile(path.join(f.workspace, 'body.py'), source);
    const { id } = await f.history.publish(f.id, { requestId: 'body', primarySource: 'body.py', sources: ['body.py'], archive: 'builds/body' },
      new Map([['body.step', Buffer.from('step')]]), null);
    const parameterEdit = { revision: id, line: 8, name: 'radius', from: 4, to: 6.5 };
    const started = await f.builds.start(f.id, 'body.py', source, undefined, undefined, undefined, { baseRevision: id, parameterEdit });
    const run = await finish(f.builds, f.id, started.id);
    assert.equal(run.state, 'succeeded', run.log);
    assert.equal((await f.builds.file(f.id, run.id, 'dims.txt')).toString(), '(6.5, 2.0)');
  } finally { await f.cleanup(); }
});
test('parameter shortcuts reject untracked uses, ambiguous bindings and unsupported imports before executing user code', async t => {
  for (const [reason, change, shared = true] of [
    ['SCOPE', 'offset = pitch / 2'],
    ['SCOPE', 'text = f"{pitch}"', false],
    ['SCOPE', 'before = globals()["pitch"]'],
    ['SCOPE', 'pass\n# ---- output ----\nextra = pitch'],
    ['BINDING', 'pitch = 8.0'],
    ['BINDING', 'pitch = 2 + 2'],
    ['BINDING', 'pitch += 2', false],
    ['BINDING', 'pass\npitch = 7.0'],
    ['BINDING', 'from math import pi as pitch'],
    ['IMPORT', 'import other_model'],
    // An unclosed expression before the feature headings also invalidates their line mapping.
    ['MISSING_LINES', 'broken = ('],
    ['UNVERIFIED', 'pass\nbroken = ('],
  ] as const) await t.test(change, async () => {
    const f = await fixture();
    try {
      const [before, ...after] = change.split('\n');
      const saved = ['# ---- params: stock ----', 'pitch = 4.0', before, '# ---- feature: base ----', 'width = pitch',
        '# ---- feature: rib ----', shared ? 'spacing = pitch' : 'spacing = width', ...after, 'raise RuntimeError("must not execute")'].join('\n');
      await fs.writeFile(path.join(f.workspace, 'body.py'), saved);
      const { id } = await f.history.publish(f.id, { requestId: 'body', primarySource: 'body.py', sources: ['body.py'], archive: 'builds/body' },
        new Map([['body.step', Buffer.from('step')]]), null);
      const parameterEdit = { revision: id, line: 4, name: 'pitch', from: 4, to: 6, ...(shared && { affectedLines: [4, 6] }) };
      await assert.rejects(f.builds.start(f.id, 'body.py', saved, undefined, undefined, undefined, { baseRevision: id, parameterEdit }),
        reason === 'MISSING_LINES' ? { status: 409, message: /affectedLines/ } : { status: 422, code: 'PARAMETER_EDIT_' + reason });
      assert.deepEqual(await f.builds.list(f.id), []);
    } finally { await f.cleanup(); }
  });
});
test('parameter edits reject fractional counts, sidecar shadows and extra Python sources while a full candidate remains available', async () => {
  const f = await fixture(), { app, builds } = await createApp(f.root), server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/${f.id}`;
  const post = (body: object) => fetch(url + '/builds', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const source = 'rack.py', saved = ['from pathlib import Path', '# ---- params: stock ----', 'count = 4',
      '# ---- feature: teeth ----', 'teeth = count', '# ---- feature: slots ----', 'slots = count + 1',
      'Path("counts.txt").write_text(str((teeth, slots)))'].join('\n');
    await fs.writeFile(path.join(f.workspace, source), saved);
    const spec = { requestId: 'rack', primarySource: source, sources: [source], archive: 'builds/rack' };
    const outputs = new Map([['rack.step', Buffer.from('step')]]);
    const { id } = await f.history.publish(f.id, spec, outputs, null);
    const parameterEdit = { revision: id, line: 4, name: 'count', from: 4, to: 6, affectedLines: [4, 6] };
    const body = { source, expectedSource: saved, baseRevision: id, parameterEdit };
    const fractional = await post({ ...body, parameterEdit: { ...parameterEdit, to: 5.5 } });
    assert.equal(fractional.status, 422);
    const failure = await fractional.json();
    assert.equal(failure.code, 'PARAMETER_EDIT_INTEGER');
    assert.match(failure.next, /cad_part source.*expectedSourceHash.*candidate/);
    const accepted = await post(body);
    assert.equal(accepted.status, 202);
    const run = await finish(builds, f.id, (await accepted.json()).id);
    assert.equal(run.state, 'succeeded', run.log);
    assert.equal((await builds.file(f.id, run.id, 'counts.txt')).toString(), '(6, 7)');
    await fs.writeFile(path.join(f.workspace, 'helper.py'), 'count = 9');
    const late = await post(body);
    assert.equal(late.status, 202);
    const rejected = await finish(builds, f.id, (await late.json()).id);
    assert.equal(rejected.state, 'failed');
    assert.match(rejected.error!, /PARAMETER_EDIT_MULTIPLE_SOURCES/);
    await jsonWrite(path.join(f.workspace, 'rack.parameters.json'), { version: 1, title: 'Rack', constraints: [],
      parameters: [{ name: 'count', label: 'Teeth', type: 'integer', unit: 'unitless', value: 4, min: 1, max: 20 }] });
    const { hash } = await (await fetch(url + '/parameters?source=rack.py')).json();
    const shadow = await post({ ...body, expectedParameters: hash });
    assert.equal(shadow.status, 422);
    assert.equal((await shadow.json()).code, 'PARAMETER_EDIT_SIDECAR');
    const revision = await f.history.publish(f.id, { ...spec, requestId: 'multi', sources: [source, 'helper.py', 'rack.parameters.json'] }, outputs, id);
    const current = { source, expectedSource: saved, baseRevision: revision.id, expectedParameters: hash };
    const multi = await post({ ...current, parameterEdit: { ...parameterEdit, revision: revision.id } });
    assert.equal(multi.status, 422);
    assert.equal((await multi.json()).code, 'PARAMETER_EDIT_MULTIPLE_SOURCES');
    const full = await post({ ...current, candidate: saved.replace('count = 4', 'from helper import count') });
    assert.equal(full.status, 202);
    const replacement = await finish(builds, f.id, (await full.json()).id);
    assert.equal(replacement.state, 'succeeded', replacement.log);
    assert.equal((await builds.file(f.id, replacement.id, 'counts.txt')).toString(), '(9, 10)');
  } finally { await builds.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await f.cleanup(); }
});
test('saved builds pin the exact HTTP bytes, publish the original entry and reject stale replacements', async () => {
  const f = await fixture(), { app, builds } = await createApp(f.root), server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/${f.id}`;
  const post = (body: object) => fetch(url + '/builds', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const source = 'design.py', file = path.join(f.workspace, source);
    const saved = '\uFEFFfrom pathlib import Path\r\nR = 25.5  # 凸台  \r\nPath("out.step").write_text(f"#1=MANIFOLD_SOLID_BREP({R})")\r\n\r\n';
    await fs.writeFile(file, saved);
    const bytes = Buffer.from(await (await fetch(url + '/file?path=' + source)).arrayBuffer());
    assert.deepEqual(bytes, Buffer.from(saved));
    const expectedSourceHash = createHash('sha256').update(bytes).digest('hex');
    const partId = (await f.store.project(f.id)).partId;
    const body = { source, partId, baseRevision: null, expectedSourceHash, expectedParameters: null };
    for (const extra of [{ expectedSourceHash: 'bad' }, { expectedSource: saved }, { expectedSource: null, candidate: 'new' },
      { partId: undefined }, { baseRevision: undefined }, { expectedSourceHash: undefined }])
      assert.equal((await post({ ...body, ...extra })).status, 400);
    for (const extra of [{ partId: 'other' }, { baseRevision: 'stale' }, { expectedParameters: 'stale' }])
      assert.equal((await post({ ...body, ...extra })).status, 409);
    for (const changed of [saved.trimEnd(), saved.replaceAll('\r\n', '\n'), saved.replace('凸台  ', '凸台 '), saved.replace('25.5', '26')]) {
      await fs.writeFile(file, changed);
      assert.equal((await post(body)).status, 412);
      assert.equal((await post({ ...body, candidate: saved })).status, 412);
    }
    assert.deepEqual(await builds.list(f.id), []);
    await fs.writeFile(file, saved);
    const response = await post(body);
    assert.equal(response.status, 202);
    const run = await finish(builds, f.id, (await response.json()).id);
    assert.equal(run.state, 'succeeded', run.log);
    assert.equal(run.sourceHash, expectedSourceHash);
    assert.equal(run.candidateHash, undefined);
    await builds.publish(f.id, run.id, false, body);
    assert.deepEqual(await fs.readFile(file), bytes);
    assert.match(await fs.readFile(path.join(f.workspace, 'design.step'), 'utf8'), /25\.5/);
    const revision = (await f.history.publications(f.id))[0].id;
    const next = await post({ ...body, baseRevision: revision, candidate: saved.replace('25.5', '26') });
    assert.equal(next.status, 202);
    const replacement = await finish(builds, f.id, (await next.json()).id);
    assert.equal(replacement.state, 'succeeded', replacement.log);
    await fs.writeFile(file, saved + '# concurrent edit');
    await assert.rejects(builds.publish(f.id, replacement.id), /源码或参数已变化/);
    assert.equal(await fs.readFile(file, 'utf8'), saved + '# concurrent edit');
    assert.match(await fs.readFile(path.join(f.workspace, 'design.step'), 'utf8'), /25\.5/);
  } finally { await builds.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await f.cleanup(); }
});

test('a digest-pinned replacement from ranged reads retains the BOM, CRLF and terminal blank line', async () => {
  const f = await fixture();
  try {
    const source = 'large.py', file = path.join(f.workspace, source);
    const saved = '\uFEFFfrom pathlib import Path\r\n' + '# padding  \r\n'.repeat(3000)
      + 'R = 25.5  \r\nPath("out.step").write_text(f"#1=MANIFOLD_SOLID_BREP({R})")\r\n\r\n';
    const updated = saved.replace('25.5', '26');
    const candidate = updated.slice(1).replaceAll('\r\n', '\n').trimEnd();
    await fs.writeFile(file, saved);
    const target = { partId: (await f.store.project(f.id)).partId, baseRevision: null, expectedSourceHash: createHash('sha256').update(saved).digest('hex') };
    const start = await f.builds.start(f.id, source, undefined, null, undefined, candidate, target);
    const run = await finish(f.builds, f.id, start.id);
    assert.equal(run.state, 'succeeded', run.log);
    assert.equal(run.candidateHash, createHash('sha256').update(updated).digest('hex'));
    await f.builds.publish(f.id, run.id, false, target);
    assert.equal(await fs.readFile(file, 'utf8'), updated);
  } finally { await f.cleanup(); }
});

test('GBK source rebuilds from raw bytes and rejects lossy parameter edits and replacements', async () => {
  const f = await fixture(), { app, builds } = await createApp(f.root), server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/${f.id}`;
  try {
    const source = 'plate.py', file = path.join(f.workspace, source);
    const saved = Buffer.concat([Buffer.from('# coding: gbk\n# '), Buffer.from('d6d0cec4', 'hex'),
      Buffer.from('\nfrom pathlib import Path\n# ---- params: plate ----\nR = 5.0\n# ---- feature: notch ----\nnotch = R\nPath("out.step").write_text(f"#1=MANIFOLD_SOLID_BREP({notch})")\n')]);
    await fs.writeFile(file, saved);
    const bytes = Buffer.from(await (await fetch(url + '/file?path=' + source)).arrayBuffer());
    assert.deepEqual(bytes, saved);
    const body = { source, partId: (await f.store.project(f.id)).partId, baseRevision: null, expectedSourceHash: createHash('sha256').update(bytes).digest('hex') };
    const post = (extra: object) => fetch(url + '/builds', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, ...extra }) });
    const response = await post({});
    assert.equal(response.status, 202);
    const run = await finish(builds, f.id, (await response.json()).id);
    assert.equal(run.state, 'succeeded', run.log);
    await builds.publish(f.id, run.id, false, body);
    const baseRevision = (await f.history.publications(f.id))[0].id;
    for (const edit of [{ parameterEdit: { revision: baseRevision, line: 6, name: 'R', from: 5, to: 6 } }, { candidate: saved.toString('utf8') }]) {
      const rejected = await post({ baseRevision, ...edit });
      assert.equal(rejected.status, 422);
      assert.match((await rejected.json()).error, /UTF-8/);
    }
    assert.equal((await builds.list(f.id)).length, 1);
    assert.deepEqual(await fs.readFile(file), saved);
  } finally { await builds.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await f.cleanup(); }
});

test('omitting the engine uses the published Gmsh run even after another build and permits explicit override', async () => {
  const f = await fixture();
  try {
    const source = 'plate.py', saved = 'from pathlib import Path\nPath("out.step").write_text("#1=MANIFOLD_SOLID_BREP(25)")\n';
    const executable = execFileSync(python, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
    await jsonWrite(path.join(f.root, 'thermal-runtime.json'), { executable });
    await fs.writeFile(path.join(f.workspace, source), saved);
    const first = await f.builds.start(f.id, source, saved, null, 'gmsh');
    assert.equal((await finish(f.builds, f.id, first.id)).state, 'succeeded');
    await f.builds.publish(f.id, first.id);
    const target = { partId: (await f.store.project(f.id)).partId, baseRevision: (await f.history.publications(f.id))[0].id,
      expectedSourceHash: createHash('sha256').update(saved).digest('hex') };
    const override = await f.builds.start(f.id, source, undefined, null, 'cadflow', undefined, target);
    assert.equal(override.engine, 'cadflow');
    await finish(f.builds, f.id, override.id);
    const rebuilt = await f.builds.start(f.id, source, undefined, null, undefined, undefined, target);
    assert.equal(rebuilt.engine, 'gmsh');
    assert.equal(rebuilt.executable, executable);
    assert.equal((await finish(f.builds, f.id, rebuilt.id)).state, 'succeeded');
  } finally { await f.cleanup(); }
});

test('a digest-pinned parameter edit preserves every byte outside the literal, including mixed endings and no final newline', async () => {
  const f = await fixture();
  try {
    const source = 'plate.py', file = path.join(f.workspace, source);
    const saved = 'from pathlib import Path\r\n# ---- params: plate ----\nR = 5.0  # mm  \r\n# ---- feature: notch ----\r\nnotch = R\nPath("out.step").write_text(f"#1=MANIFOLD_SOLID_BREP({notch})")  ';
    await fs.writeFile(file, saved);
    const revision = await f.history.publish(f.id, { requestId: 'plate', primarySource: source, sources: [source], archive: 'builds/plate' },
      new Map([['plate.step', Buffer.from('step')]]), null);
    const target = { partId: (await f.store.project(f.id)).partId, baseRevision: revision.id,
      expectedSourceHash: createHash('sha256').update(saved).digest('hex'),
      parameterEdit: { revision: revision.id, line: 4, name: 'R', from: 5, to: 6.5 } };
    const started = await f.builds.start(f.id, source, undefined, null, 'cadflow', undefined, target);
    const run = await finish(f.builds, f.id, started.id);
    assert.equal(run.state, 'succeeded', run.log);
    assert.equal(await fs.readFile(file, 'utf8'), saved);
    await f.builds.publish(f.id, run.id, false, target);
    assert.equal(await fs.readFile(file, 'utf8'), saved.replace('5.0', '6.5'));
  } finally { await f.cleanup(); }
});

test('runtime probes a real Python interpreter and rejects command strings without executing a shell', async () => {
  const f = await fixture();
  try { const runtime = new Runtime(f.root), probe = await runtime.save(python); assert.equal(probe.python, true); assert.equal(typeof probe.cadflow, 'boolean'); assert(probe.version); assert.deepEqual(await runtime.config(), { executable: python }); await assert.rejects(() => runtime.probe('python -c print(1)'), /绝对路径/); assert.equal((await runtime.probe(path.join(f.root, 'missing-python.exe'))).python, false); }
  finally { await f.cleanup(); }
});
test('real Python builds a snapshot, preserves original files and publishes verified outputs to a new project directory', async () => {
  const f = await fixture();
  try {
    const script = 'from pathlib import Path\nprint("中文构建日志",flush=True)\nPath("artifacts/result.txt").write_text("new result",encoding="utf-8")\n';
    await fs.writeFile(path.join(f.workspace, 'model.py'), script); await fs.writeFile(path.join(f.workspace, 'artifacts/result.txt'), 'original');
    const started = await f.builds.start(f.id, 'model.py', script), run = await finish(f.builds, f.id, started.id);
    assert.equal(run.state, 'succeeded', run.error + '\n' + run.log); assert.match(run.log, /中文构建日志/); assert.equal(run.exitCode, 0);
    assert.equal(run.sourceHash, createHash('sha256').update(script).digest('hex')); assert.deepEqual(run.artifacts.map(a => a.path), ['artifacts/result.txt']);
    assert.equal(await fs.readFile(path.join(f.workspace, 'artifacts/result.txt'), 'utf8'), 'original');
    const saved = await f.builds.publish(f.id, run.id); assert.equal(await fs.readFile(path.join(f.workspace, saved.path, 'artifacts/result.txt'), 'utf8'), 'new result');
    assert.deepEqual(await f.builds.publish(f.id, run.id), saved); assert.equal(await fs.readFile(path.join(f.workspace, 'artifacts/result.txt'), 'utf8'), 'original');
    assert((await f.history.list(f.id)).length >= 3);
    assert.equal((await new Builds(f.store, f.history, new Events()).list(f.id))[0].published, saved.path);
    await fs.writeFile(path.join(f.root, 'build-work', run.id, 'artifacts/result.txt'), 'tampered');
    await assert.rejects(() => f.builds.file(f.id, run.id, 'artifacts/result.txt'), /已变化/);
  } finally { await f.cleanup(); }
});
test('PLATE publishes eleven revisions in place, rejects stale writes and restores without losing unrelated files', async () => {
  const f = await fixture();
  try {
    const entry = path.join(f.workspace, 'PLATE.py');
    let source = '# initial';
    await fs.writeFile(entry, source);
    await fs.writeFile(path.join(f.workspace, 'helper.py'), 'value=1');
    for (let i = 0; i < 11; i++) {
      const candidate = 'from pathlib import Path\nPath("PLATE.step").write_text("#1=MANIFOLD_SOLID_BREP(' + i + ')")\n' +
        (i === 0 ? 'Path("PLATE.FCStd").write_text("old")' : '');
      const run = await f.builds.start(f.id, 'PLATE.py', source, undefined, 'cadflow', candidate);
      assert.equal((await finish(f.builds, f.id, run.id)).state, 'succeeded');
      assert.equal(await fs.readFile(entry, 'utf8'), source);
      if (i === 1) await fs.unlink(path.join(f.workspace, 'PLATE.step'));
      if (i === 2) {
        await fs.writeFile(path.join(f.workspace, 'PLATE.step'), 'external CAD edit');
        let confirmFiles = '';
        await assert.rejects(f.builds.publish(f.id, run.id), (error: Error & { confirmFiles: string }) => !!(confirmFiles = error.confirmFiles));
        assert.equal(await fs.readFile(entry, 'utf8'), source);
        assert.equal(await fs.readFile(path.join(f.workspace, 'PLATE.step'), 'utf8'), 'external CAD edit');
        await f.builds.publish(f.id, run.id, false, { confirmFiles });
      }
      await f.builds.publish(f.id, run.id);
      await f.builds.publish(f.id, run.id);
      source = candidate;
    }
    const list = await f.history.publications(f.id);
    assert.equal(list.length, 11);
    assert.deepEqual((await fs.readdir(f.workspace)).filter(n => n.startsWith('PLATE')).sort(), ['PLATE.py', 'PLATE.step']);
    for (const [i, revision] of list.entries()) assert.equal((await f.history.file(f.id, revision.id, 'PLATE.step')).toString(), '#1=MANIFOLD_SOLID_BREP(' + (10-i) + ')');
    await fs.writeFile(entry, '# draft');
    await assert.rejects(f.history.restorePublication(f.id, list[10].id, list[0].id, 'restore'), /未发布/);
    await fs.writeFile(entry, source);
    await fs.writeFile(path.join(f.workspace, 'notes.txt'), 'keep');
    await f.history.restorePublication(f.id, list[10].id, list[0].id, 'restore');
    assert.equal((await f.history.publications(f.id)).length, 12);
    assert.equal(await fs.readFile(path.join(f.workspace, 'notes.txt'), 'utf8'), 'keep');
    assert.equal(await fs.readFile(path.join(f.workspace, 'PLATE.FCStd'), 'utf8'), 'old');
    assert.match(await fs.readFile(entry, 'utf8'), /FCStd/);
    await assert.rejects(f.history.restorePublication(f.id, list[1].id, list[0].id, 'stale'), /修订已变化/);
  } finally { await f.cleanup(); }
});

test('only matched, bounded geometry observations reach the build status, never its publication receipt', async () => {
  const f = await fixture();
  try {
    const sdk = path.join(f.workspace, 'cadflow');
    await fs.mkdir(sdk);
    await fs.writeFile(path.join(sdk, '__init__.py'), '');
    const body = '#1=MANIFOLD_SOLID_BREP(part)';
    const hash = createHash('sha256').update(body).digest('hex');
    const example = { step: 3, operation: 'cut', label: '偏心切除', kind: 'equalMetrics',
      solidsBefore: 1, solidsAfter: 1, facesBefore: 8, facesAfter: 8, volume: 84 };
    const summary = { scope: 'primary-chain', total: 3, compared: 2, stopped: 'timeLimit', finalSolids: 1,
      equalMetricCount: 1, solidCountChangeCount: 0, examples: [example] };
    const record = { model: 'part.step', source_sha256: hash, ...summary };
    const build = async (payload: string, extra = '') => {
      const script = [
        'import cadflow', 'from pathlib import Path',
        'Path("part.step").write_text("'+body+'")',
        'Path(".cadflow-preview/'+hash+'.observations.json").write_text('+JSON.stringify(payload)+', encoding="utf8")',
        extra,
      ].join('\n');
      const started = await f.builds.start(f.id, 'part.py', null, null, 'cadflow', script);
      const run = await finish(f.builds, f.id, started.id);
      assert.equal(run.state, 'succeeded', run.log);
      return run;
    };
    for (const invalid of [{model:'other.stp'}, {source_sha256:'a'.repeat(64)}, {compared:0},
      {examples:[{...example, facesAfter:9}]}, {examples:[{...example, label:'x'.repeat(97)}]}]) {
      assert.equal((await build(JSON.stringify({...record, ...invalid}))).geometryObservations, undefined);
    }
    assert.equal((await build('{')).geometryObservations, undefined);
    const expected = {...summary, summary: '第3步切除前后体积、面数和实体数均相同，可能未改变材料，值得核对。最终实体数为1。这里只列出部分主链操作。指标相同不能证明几何相同，也不能代替具体尺寸或贯通检查。'};
    const twin = await build(JSON.stringify(record), 'Path("extra.stp").write_text("'+body+'")');
    assert.equal(twin.geometryObservations, undefined);
    assert.deepEqual(twin.geometryByStep, {total:2, items:[{stepPath:'part.step', sha256:hash, observations:expected}]});
    const more = (i: number) => {
      const data = '#1=MANIFOLD_SOLID_BREP(item'+i+')';
      const model = '零件'+i+'.STP';
      const source_sha256 = createHash('sha256').update(data).digest('hex');
      const note = {...record, source_sha256, model, finalSolids: i+1};
      return ['Path("'+model+'").write_text("'+data+'")',
        'Path(".cadflow-preview/'+source_sha256+'.observations.json").write_text('+JSON.stringify(JSON.stringify(note))+', encoding="utf8")'].join('\n');
    };
    const multi = await build('{', [1,2,3,4,5].map(more).join('\n'));
    assert.equal(multi.geometryObservations, undefined);
    assert.equal(multi.geometryByStep?.total, 6);
    assert.equal(multi.geometryByStep?.items.length, 4);
    for (const item of multi.geometryByStep!.items) {
      assert.equal(item.sha256, multi.artifacts.find(a=>a.path===item.stepPath)?.hash);
      assert.equal(item.stepPath, '零件'+(item.observations.finalSolids!-1)+'.STP');
    }
    const graphRow = {step:4, operation:'intersect', kind:'sameOperand', label:'求交',
      solidsBefore:1, solidsAfter:1, facesBefore:8, facesAfter:8};
    const graph = {source:'GraphSession', model:record.model, source_sha256:hash, scope:record.scope,
      total:3, compared:3, finalSolids:1, sameOperandCount:1, examples:[graphRow]};
    const observed = await build(JSON.stringify(graph));
    assert.equal(observed.geometryObservations?.sameOperandCount, 1);
    assert.equal(observed.geometryObservations?.source, 'GraphSession');
    assert.equal('equalMetricCount' in observed.geometryObservations!, false);
    assert.equal('solidCountChangeCount' in observed.geometryObservations!, false);
    assert.deepEqual(observed.geometryObservations?.examples, [graphRow]);
    assert.match(observed.geometryObservations!.summary!, /第4步求交返回了第一输入实体本身/);
    assert.doesNotMatch(observed.geometryObservations!.summary!, /体积/);
    assert.equal((await build(JSON.stringify({...graph,examples:[{...graphRow,volume:84}]}))).geometryObservations, undefined);
    assert.equal((await build(JSON.stringify({...record,examples:[graphRow]}))).geometryObservations, undefined);
    const run = await build(JSON.stringify({...record, extra:'ignored', examples:[{...example,other:'ignored'}]}));
    assert.equal(run.geometryByStep, undefined);
    assert.deepEqual(run.geometryObservations, expected);
    assert.equal('geometryObservations' in await f.builds.publish(f.id, run.id), false);
    assert.deepEqual((await f.builds.read(f.id, run.id)).geometryObservations, expected);
  } finally { await f.cleanup(); }
});

test('feature frames follow the exported body, exclude tools and stay private to the build', async () => {
  const f = await fixture();
  try {
    const dir = path.join(f.workspace, 'cadflow');
    await fs.mkdir(dir);
    // The SDK attaches the operation when the Model method returns. A tool's
    // own heading is only available through that recorded design node.
    await fs.writeFile(path.join(dir, '__init__.py'), 'from .frontend import Shape');
    await fs.writeFile(path.join(dir, 'design.py'), `
from types import SimpleNamespace
def record(fn):
    def build(self, *args):
        result = fn(self, *args)
        result._design = SimpleNamespace(op=fn.__name__, params={}, inputs=[x._design for x in args if hasattr(x, "_design")])
        return result
    return build
`);
    await fs.writeFile(path.join(dir, 'frontend.py'), `
from pathlib import Path
from .design import record
class Shape:
    topology = {"faces": 2}
    @property
    def bbox(self): return (0, 0, 0, self.n, 1, 1)
    def __init__(self, n): self.n = n
    def export_stl(self, path): Path(path).write_bytes(bytes([self.n]) + bytes(83))
    def export_step(self, path): Path(path).write_text("#1=MANIFOLD_SOLID_BREP(part)")
class Model:
    def faces(self, shape): return (Shape(1), shape)
    @record
    def box(self, n): return Shape(n)
    @record
    def union(self, left, right): return Shape(left.n + right.n)
    @record
    def cut(self, body, tool): return Shape(body.n - tool.n)
`);
    const code = `from cadflow.frontend import Model
m = Model()
# ---- feature: base ----
part = m.box(10)
# ---- feature: bore ----
tool = m.box(3)
# ---- feature: boss ----
part = m.union(part, m.box(5))
unused = m.box(99)
m.cut(part, tool).export_step('part.step')
`;
    const started = await f.builds.start(f.id, 'part.py', null, null, 'cadflow', code);
    const run = await finish(f.builds, f.id, started.id);
    assert.equal(run.state, 'succeeded', run.log);
    assert.deepEqual(run.featurePreview, ['长方体 · base', '合并 · boss', '切除 · bore']);
    assert.deepEqual(run.featureRegions, [['base', 0, 0, 0, 1, 1, 1], ['bore', 0, 0, 0, 12, 1, 1]]);
    assert.deepEqual(run.artifacts.map(a => a.path), ['part.step']);
    for (const [i, value] of [10, 15, 12].entries()) assert.equal((await f.builds.preview(f.id, run.id, i))[0], value);
    await assert.rejects(f.builds.preview(f.id, run.id, 3), /没有此特征预览/);
  } finally { await f.cleanup(); }
});

test('first build creates a single entry only on publish and selects one STEP before archiving', async () => {
  const f = await fixture();
  try {
    const code = 'from pathlib import Path\nfor n in ("inner","outer"): Path(n+".step").write_text("#1=MANIFOLD_SOLID_BREP("+n+")")';
    const run = await f.builds.start(f.id, 'PLATE.py', null, null, 'cadflow', code);
    assert.equal((await finish(f.builds, f.id, run.id)).state, 'succeeded');
    await assert.rejects(f.builds.publish(f.id, run.id), /主 STEP/);
    await assert.rejects(fs.access(path.join(f.workspace, 'builds', run.id)));
    await assert.rejects(fs.access(path.join(f.workspace, 'PLATE.py')));
    await f.builds.publish(f.id, run.id, false, { primaryModel: 'outer.step' });
    assert.equal(await fs.readFile(path.join(f.workspace, 'PLATE.py'), 'utf8'), code);
    assert.match(await fs.readFile(path.join(f.workspace, 'PLATE.step'), 'utf8'), /outer/);
    await assert.rejects(f.builds.start(f.id, 'other.py', null, null, 'cadflow', code), /已有主入口/);
  } finally { await f.cleanup(); }
});

test('a STEP output without solids, shells or curves fails the build instead of publishing an empty part', async () => {
  const f = await fixture();
  try {
    const empty = 'from pathlib import Path\nPath("model.step").write_text("ISO-10303-21;\\nHEADER;\\nENDSEC;\\nDATA;\\n#1 = CARTESIAN_POINT(\'\',(0.,0.,0.));\\nENDSEC;\\nEND-ISO-10303-21;\\n")\n';
    await fs.writeFile(path.join(f.workspace, 'empty.py'), empty);
    const failed = await finish(f.builds, f.id, (await f.builds.start(f.id, 'empty.py', empty)).id);
    assert.equal(failed.state, 'failed'); assert.match(failed.error!, /model\.step 不含任何实体.*synchronize/); assert.deepEqual(failed.artifacts, []);
    const solid = 'from pathlib import Path\nPath("model.step").write_text("DATA;\\n#15 = MANIFOLD_SOLID_BREP(\'\',#16);\\nENDSEC;\\n")\n';
    await fs.writeFile(path.join(f.workspace, 'solid.py'), solid);
    const built = await finish(f.builds, f.id, (await f.builds.start(f.id, 'solid.py', solid)).id);
    assert.equal(built.state, 'succeeded', built.error); assert.deepEqual(built.artifacts.map(a => a.path), ['model.step']);
  } finally { await f.cleanup(); }
});
test('failed and cancelled processes cannot replace project outputs; project locks and stale source are enforced', async () => {
  const f = await fixture();
  try {
    const failure = 'from pathlib import Path\nPath("artifacts/result.txt").write_text("broken")\nraise RuntimeError("deliberate failure")\n';
    await fs.writeFile(path.join(f.workspace, 'fail.py'), failure); await fs.writeFile(path.join(f.workspace, 'artifacts/result.txt'), 'original');
    await assert.rejects(() => f.builds.start(f.id, 'parts/shaft/entry.py', failure), /目标零件/);
    await assert.rejects(() => f.builds.start(f.id, '../fail.py', failure)); await assert.rejects(() => f.builds.start(f.id, 'fail.py', 'stale'), /源码已变化/);
    const bad = await f.builds.start(f.id, 'fail.py', failure), failed = await finish(f.builds, f.id, bad.id);
    assert.equal(failed.state, 'failed'); assert.match(failed.log, /deliberate failure/); await assert.rejects(() => f.builds.publish(f.id, bad.id), /成功产物/);
    const slow = 'import time\nprint("started",flush=True)\ntime.sleep(60)\n'; await fs.writeFile(path.join(f.workspace, 'slow.py'), slow);
    const running = await f.builds.start(f.id, 'slow.py', slow);
    await assert.rejects(() => f.builds.start(f.id, 'fail.py', failure), /项目正在构建/);
    const until = Date.now() + 20000;
    while (!(await f.builds.read(f.id, running.id)).log.includes('started') && Date.now() < until) await new Promise(r => setTimeout(r, 100));
    assert.match((await f.builds.read(f.id, running.id)).log, /started/);
    const cancelled = await f.builds.cancel(f.id, running.id); assert.equal(cancelled.state, 'cancelled');
    assert.equal(await fs.readFile(path.join(f.workspace, 'artifacts/result.txt'), 'utf8'), 'original');
    const release = f.store.acquire(f.id); release();
    const other = await f.store.createProject('另一个项目'); await assert.rejects(() => f.builds.read(other.id, running.id), /不存在/);
  } finally { await f.cleanup(); }
});
test('interrupted records are recovered without publishing partial workspace files', async () => {
  const f = await fixture();
  try {
    const id = '12345678-1234-1234-1234-123456789abc';
    await fs.mkdir(path.join(f.store.projectRoot(f.id), 'builds', id), { recursive: true });
    assert.deepEqual(await f.builds.list(f.id), [], 'a newly created run directory is not visible until its initial record is committed');
    await jsonWrite(path.join(f.store.projectRoot(f.id), 'builds', id, 'run.json'), { id, source: 'model.py', sourceHash: '', executable: python, createdAt: new Date().toISOString(), state: 'running', log: 'partial', truncated: false, artifacts: [] });
    await f.builds.recover(); assert.equal((await f.builds.read(f.id, id)).state, 'interrupted'); await assert.rejects(() => f.builds.publish(f.id, id), /成功产物/);
  } finally { await f.cleanup(); }
});
test('HTTP runtime, build, verified download and publish endpoints form a complete workflow', async () => {
  const f = await fixture(), { app, builds } = await createApp(f.root), server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`, url = `${base}/projects/${f.id}/builds`;
  const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const probe = await post(`${base}/runtime/probe`, { executable: python }); assert.equal(probe.status, 200); assert.equal((await probe.json()).python, true);
    const script = 'from pathlib import Path\nPath("result.json").write_text("{\\"executed\\":true}")\n';
    await fs.writeFile(path.join(f.workspace, 'model.py'), script);
    const response = await post(url, { source: 'model.py', expectedSource: script }); assert.equal(response.status, 202);
    const { id } = await response.json(), run = await finish(builds, f.id, id); assert.equal(run.state, 'succeeded', run.log);
    const download = await fetch(`${url}/${id}/file?path=result.json`); assert.equal(download.status, 200); assert.match(download.headers.get('content-disposition') || '', /attachment/); assert.deepEqual(await download.json(), { executed: true });
    assert.equal((await fetch(`${url}/${id}/file?path=../runtime.json`)).status, 404);
    const published = await post(`${url}/${id}/publish`, {}); assert.equal(published.status, 200); assert((await published.json()).path.startsWith('builds/'));
    assert.equal((await fetch(url).then(r => r.json()))[0].state, 'succeeded');
  } finally { await builds.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await f.cleanup(); }
});
test('publish resumes metadata and history after files were committed but project touch failed', async t => {
  const f = await fixture();
  try {
    const script = 'from pathlib import Path\nPath("result.txt").write_text("complete")\n';
    await fs.writeFile(path.join(f.workspace, 'model.py'), script);
    const started = await f.builds.start(f.id, 'model.py', script), run = await finish(f.builds, f.id, started.id);
    const touch = t.mock.method(f.store, 'touch', async () => { throw new Error('transient metadata failure'); });
    await assert.rejects(() => f.builds.publish(f.id, run.id), /metadata failure/); touch.mock.restore();
    const partial = await f.builds.read(f.id, run.id); assert(partial.published); assert.equal(partial.publishedRevision, undefined);
    const repaired = await f.builds.publish(f.id, run.id); assert.equal(repaired.path, partial.published);
    assert((await f.builds.read(f.id, run.id)).publishedRevision);
    assert.equal(await fs.readFile(path.join(f.workspace, repaired.path, 'result.txt'), 'utf8'), 'complete');
  } finally { await f.cleanup(); }
});
test('Windows atomic JSON replacement retries transient sharing failures without deleting the target', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture();
  try {
    const file = path.join(f.root, 'atomic.json'); await jsonWrite(file, { version: 1 });
    const rename = fs.rename.bind(fs); let failures = 0;
    t.mock.method(fs, 'rename', async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
      if (to === file && failures++ < 2) { assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { version: 1 }); throw Object.assign(new Error('sharing violation'), { code: 'EPERM' }); }
      return rename(from, to);
    });
    await jsonWrite(file, { version: 2 }); assert.equal(failures, 3); assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { version: 2 });
  } finally { await f.cleanup(); }
});
test('cancel terminates a Python process tree before a background child can write its artifact', async () => {
  const f = await fixture(), controller = new AbortController();
  try {
    const child = 'import time;from pathlib import Path;time.sleep(5);Path("late.txt").write_text("should not exist")';
    const parent = `import subprocess,sys,time\nsubprocess.Popen([sys.executable,"-c",${JSON.stringify(child)}])\nprint("child-started",flush=True)\ntime.sleep(60)\n`;
    const result = await runProcess(python, ['-u', '-c', parent], { cwd: f.root, signal: controller.signal, timeout: 12000, output: text => { if (text.includes('child-started')) controller.abort(); } });
    assert(controller.signal.aborted); assert.equal(result.timedOut, false); assert.notEqual(result.code, 0);
    await assert.rejects(fs.access(path.join(f.root, 'late.txt')));
    const probe = await f.builds.runtime.probe(python); assert(!probe.message.includes('\uFFFD')); assert.match(probe.message, /CadFlow/);
  } finally { await f.cleanup(); }
});
