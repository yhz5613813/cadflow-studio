import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Store, scanArtifacts, foreignTopLevel } from '../server/storage.js';
import { createApp } from '../server/app.js';
import { History } from '../server/history.js';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'castudio-parts-'));
  const store = new Store(root); await store.init();
  return { store, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}
const write = async (file: string, text: string) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); };

test('a part lives under parts/<slug> of its root and is listed after the default part', async () => {
  const { store, cleanup } = await fixture();
  try {
    const root = await store.createProject('减速器');
    const [a, b, c] = await Promise.all([store.createPart(root.id, 'Gear Box'), store.createPart(root.id, 'Gear Box'), store.createPart(root.id, '端盖')]);
    assert.deepEqual([a.slug, b.slug, c.slug], ['gear-box', 'gear-box', 'part']);
    assert.equal(a.partId, b.partId);
    assert.equal(a.id, `${root.id}--gear-box`);
    assert.equal(store.workspace(a.id), path.join(store.workspace(root.id), 'parts', 'gear-box'));
    assert.deepEqual((await store.parts(root.id)).map(p => p.slug), ['default', 'gear-box', 'part']);
    assert.deepEqual((await store.projects()).map(p => p.id), [root.id]);
    assert.equal((await store.records()).length, 3);
    await assert.rejects(store.parts(a.id), /零件下不能再列出零件/);
    assert.equal((await store.createPart(root.id, 'default')).slug, 'part-2');
    // Discovery alone has no write authority.
    await fs.mkdir(path.join(store.workspace(root.id), 'parts', 'housing'), { recursive: true });
    await fs.mkdir(path.join(store.workspace(root.id), 'parts', 'Bad_Name'), { recursive: true });
    const listed = await store.parts(root.id);
    assert.equal(listed.find(p => p.slug === 'housing'), undefined);
    assert.ok((await store.suggestions(root.id)).unregistered.includes('housing'));
    assert.equal(listed.some(p => p.slug === 'Bad_Name'), false);
    await assert.rejects(store.createPart(root.id, 'housing'), /未登记/);
    await assert.rejects(store.createPart(root.id, 'Gear Box V2'), /派生/);
    const variant = await store.createPart(root.id, 'Gear Box V2', a.partId);
    assert.equal(variant.derivedFrom, a.partId);
    await store.deletePart(root.id, a.slug);
    assert.notEqual((await store.createPart(root.id, a.name)).partId, a.partId);
  } finally { await cleanup(); }
});

test('the root lists and records only its own files; restoring default keeps other parts', async () => {
  const { store, cleanup } = await fixture();
  try {
    const root = await store.createProject('装配');
    const part = await store.createPart(root.id, 'shaft');
    const rootWs = store.workspace(root.id), partWs = store.workspace(part.id);
    await write(path.join(rootWs, 'model.step'), 'root v1');
    await write(path.join(partWs, 'shaft.step'), 'shaft v1');
    assert.deepEqual((await scanArtifacts(rootWs, foreignTopLevel(root.id))).map(f => f.path), ['model.step']);
    assert.deepEqual((await scanArtifacts(partWs, foreignTopLevel(part.id))).map(f => f.path), ['shaft.step']);

    const history = new History(store);
    const v1 = await history.snapshot(root.id, 'v1');
    assert.equal(v1.files, 1);
    await write(path.join(rootWs, 'model.step'), 'root v2');
    await write(path.join(partWs, 'shaft.step'), 'shaft v2');
    await write(path.join(partWs, 'extra.step'), 'new');
    const comparison = await history.compare(root.id, v1.id);
    assert.deepEqual(comparison.changes.map(c => c.path), ['model.step']);
    await history.restore(root.id, v1.id, comparison.fingerprint);
    assert.equal(await fs.readFile(path.join(rootWs, 'model.step'), 'utf8'), 'root v1');
    assert.equal(await fs.readFile(path.join(partWs, 'shaft.step'), 'utf8'), 'shaft v2');
    assert.equal(await fs.readFile(path.join(partWs, 'extra.step'), 'utf8'), 'new');
  } finally { await cleanup(); }
});

test('deleting an empty part removes its folder; deleting an empty root removes its part records', async () => {
  const { store, cleanup } = await fixture();
  try {
    const root = await store.createProject('空');
    const a = await store.createPart(root.id, 'a'), b = await store.createPart(root.id, 'b');
    await store.deleteProject(a.id);
    await assert.rejects(fs.access(store.workspace(a.id)));
    assert.deepEqual((await store.parts(root.id)).map(p => p.slug), ['default', 'b']);
    await write(path.join(store.workspace(b.id), 'b.step'), 'x');
    await assert.rejects(store.deleteProject(root.id), /请先清空/);
    await fs.rm(path.join(store.workspace(b.id), 'b.step'));
    await store.deleteProject(root.id);
    assert.deepEqual(await store.records(), []);
  } finally { await cleanup(); }
});

test('session targets reject foreign identities, stale revisions and retargeting, and see drafts across sessions', async t => {
  const f = await appFixture();
  try {
    const root = await f.store.createProject('assy'), a = await f.store.createPart(root.id, 'PLATE'), b = await f.store.createPart(root.id, 'B');
    const url = root.id + '/target';
    const pin = { sessionId: 'first', part: a.slug, partId: a.partId, revision: null };
    assert.equal((await f.send(url, 'POST', { ...pin, partId: b.partId })).status, 409);
    assert.equal((await f.send(url, 'POST', { ...pin, revision: 'old' })).status, 409);
    assert.equal((await f.send(url, 'POST', pin)).status, 200);
    assert.equal((await f.send(url, 'POST', { ...pin, partId: b.partId, part: b.slug })).status, 409);
    assert.equal(await (await f.send(url + '?client=second', 'GET')).json(), null);
    for (const dirty of [true, false]) {
      await f.send(a.id + '/draft', 'PUT', { client: 'second', dirty });
      const target = await (await f.send(url + '?client=first', 'GET')).json();
      assert.equal(target.partId, a.partId);
      assert.equal(target.dirty, dirty);
    }
    const now = Date.now();
    const clock = t.mock.method(Date, 'now', () => now);
    await f.send(a.id + '/draft', 'PUT', { client: 'second', windowId: 'left', dirty: true });
    await f.send(a.id + '/draft', 'PUT', { client: 'second', windowId: 'right', dirty: false });
    assert.deepEqual((await (await f.send(url + '?client=first', 'GET')).json()).draftWindows, ['second / left']);
    clock.mock.mockImplementation(() => now + 120001);
    assert.equal((await (await f.send(url + '?client=first', 'GET')).json()).dirty, false);
    clock.mock.restore();
    for (const segment of ['parts.', 'parts ']) assert.equal((await f.send(root.id + '/file', 'PUT', { path: segment + '/x/a.py', text: 'no' })).status, 400);
    await f.store.deletePart(root.id, a.slug);
    await f.store.createPart(root.id, 'PLATE');
    assert.equal((await f.send(url + '?client=first', 'GET')).status, 409);
  } finally { await f.cleanup(); }
});

async function appFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'castudio-parts-app-'));
  const { app, store, events } = await createApp(root);
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects`;
  const emitted: string[] = [], emit = events.emit.bind(events);
  events.emit = (project, type, data) => { emitted.push(`${project}:${type}`); emit(project, type, data); };
  const send = (url: string, method: string, body?: unknown) => fetch(`${base}/${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
  return { store, send, emitted, cleanup: async () => { events.dispose(); await new Promise(resolve => server.close(resolve)); await fs.rm(root, { recursive: true, force: true }); } };
}

test('directed offsets survive target refresh, reject contradictory drawings and guard rotated assembly anchors', async () => {
  const f = await appFixture();
  try {
    const root = await f.store.createProject('Drawing'), part = await f.store.createPart(root.id, 'support');
    const history = new History(f.store), sessionId = 'cad-owner';
    const target = { sessionId, partId: root.partId, part: 'default', revision: null };
    const bind = () => f.send(root.id + '/target', 'POST', target);
    assert.equal((await bind()).status, 200);
    const register = (version: number, anchors: object[], offsets: object[]) => f.send(root.id + '/relations', 'POST',
      { sessionId, partId: root.partId, baseRevision: null, version, relations: { anchors, offsets } });
    const anchors = ['A','B','C'].map((name,i) => ({ name, point: [i,20,0], direction: [0,-1,0] }));
    const offset = (a: string, b: string, mm: number, evidence: string) => ({ a,b,mm,evidence,axis:'y',tolerance:0.01,toleranceSource:'fixture' });
    const chain = [offset('A','B',2,'front'),offset('B','C',3,'section')];
    assert.equal((await register(0, anchors, [{ ...chain[0], axis: 'x' }])).status, 400);
    assert.equal((await register(0, anchors, [...chain,offset('C','A',-6,'sheet 2')])).status, 409);
    assert.equal((await register(0, anchors, [...chain,offset('C','A',-5,'sheet 2')])).status, 200);
    assert.equal((await register(1, anchors, chain)).status, 409);
    assert.equal((await bind()).status, 200);
    assert.equal((await register(0, anchors, chain)).status, 409);
    await assert.rejects(history.publish(root.id, { requestId:'x', primarySource:'p.py', sources:[], archive:'builds/x' },
      new Map([['p.stl',Buffer.from('no step')]]), null, undefined, undefined, undefined, { sessionId, version:1 }), /未生成 STEP/);
    const release = await history.publish(part.id, { requestId:'a', primarySource:'p.py', sources:[], archive:'builds/a' },
      new Map([['p.step',Buffer.from('published')]]), null);
    const local = ['A','B'].map((name,i) => ({ name, component:name, partId:part.partId, revision:release.id, path:'p.step', point:[i,0,0] }));
    assert.equal((await register(1, local, [offset('A','B',1,'assembly')])).status, 200);
    const data = await (await f.send(root.id + '/target?client=' + sessionId, 'GET')).json();
    assert.equal(data.relations.step.offsets.length, 3);
    const url = root.id + '/assembly';
    const save = async (angle: number, version = 2, revision?: string) => f.send(url, 'PUT', {
      etag:(await (await f.send(url, 'GET')).json()).etag, relationPin: { sessionId, version },
      assembly:{ version:1, components:local.map(a => ({ id:a.name, part:part.slug, ...(revision ? { partId: a.partId, revision } : {}), path:a.path, position:[0,0,0], rotation:[0,0,angle] })) },
    });
    assert.equal((await save(90, 1)).status, 409);
    assert.equal((await save(-90)).status, 409);
    assert.equal((await save(90)).status, 200);
    const switchTo = { sessionId, partId: part.partId, part: part.slug, revision: release.id, expectedVersion: 2 };
    assert.equal((await f.send(root.id + '/target', 'POST', switchTo)).status, 200);
    const other = await (await f.send(root.id + '/target?client=' + sessionId, 'GET')).json();
    assert.equal(other.relations, undefined);
    assert.equal(other.relationVersion, 3);
    assert.equal((await save(90)).status, 409);
    assert.equal((await f.send(root.id + '/target', 'POST', { ...target, expectedVersion: 3 })).status, 200);
    assert.equal((await f.send(root.id + '/target', 'POST', switchTo)).status, 409);
    const restored = await (await f.send(root.id + '/target?client=' + sessionId, 'GET')).json();
    assert.deepEqual(restored.relations, data.relations);
    assert.equal((await save(90)).status, 409);
    assert.equal((await save(90, 4)).status, 200);
    await write(path.join(f.store.workspace(part.id),'p.step'),'external edit');
    assert.equal((await save(90, 4)).status, 409);
    assert.equal((await save(90, 4, release.id)).status, 200);
    assert.equal((await save(-90, 4, release.id)).status, 409);
  } finally { await f.cleanup(); }
});

test('legacy and externally edited outputs require byte-specific confirmation, missing outputs rebuild', async () => {
  const f = await appFixture();
  try {
    const part = await f.store.createProject('PLATE'), id = part.id, history = new History(f.store);
    const file = path.join(f.store.workspace(id), 'PLATE.step');
    await fs.writeFile(path.join(f.store.workspace(id), 'PLATE.py'), 'source');
    await fs.writeFile(file, 'legacy');
    const publish = (confirm?: string) => history.publish(id, { requestId: 'first', archive: 'builds/test', primarySource: 'PLATE.py', sources: ['PLATE.py'] },
      new Map([['PLATE.step', Buffer.from('new')]]), null, undefined, undefined, confirm);
    let confirmation = '';
    await assert.rejects(publish(), (e: Error & { confirmFiles: string }) => !!(confirmation = e.confirmFiles));
    assert.equal(await fs.readFile(file, 'utf8'), 'legacy');
    const first = await publish(confirmation);
    const url = id + '/publications/' + first.id + '/restore';
    const body = { partId: part.partId, baseRevision: first.id, requestId: 'restore' };
    await fs.writeFile(file, 'external');
    assert.equal(await (await f.send(id + '/file?path=PLATE.step', 'GET')).text(), 'external');
    const conflict = await f.send(url, 'POST', body);
    assert.equal(conflict.status, 409);
    const { confirmFiles } = await conflict.json();
    assert.ok(confirmFiles);
    await fs.writeFile(file, 'changed again');
    const stale = await f.send(url, 'POST', { ...body, confirmFiles });
    assert.equal(stale.status, 409);
    const confirmed = { ...body, confirmFiles: (await stale.json()).confirmFiles };
    await f.send(id + '/draft', 'PUT', { client: 'another', dirty: true });
    assert.equal((await f.send(url, 'POST', confirmed)).status, 409);
    await f.send(id + '/draft', 'PUT', { client: 'another', dirty: false });
    const restored = await f.send(url, 'POST', confirmed);
    assert.equal(restored.status, 200);
    const backup = (await history.list(id))[1];
    assert.equal((await history.file(id, backup.id, 'PLATE.step')).toString(), 'changed again');
    await fs.unlink(file);
    assert.equal((await f.send(url, 'POST', { ...body, requestId: 'rebuild', baseRevision: (await restored.json()).id })).status, 200);
    assert.equal(await fs.readFile(file, 'utf8'), 'new');
  } finally { await f.cleanup(); }
});

test('part list, download and restore bind to the registered PLATE and its current revision', async () => {
  const f = await appFixture();
  try {
    const root = await f.store.createProject('assembly');
    const part = await f.store.createPart(root.id, 'PLATE');
    const history = new History(f.store), workspace = f.store.workspace(part.id);
    await fs.writeFile(path.join(workspace, 'PLATE.py'), 'original');
    await fs.mkdir(path.join(workspace, 'builds', 'old'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'builds', 'old', 'PLATE.step'), 'legacy');
    const current = await history.publish(part.id, { requestId: 'one', primarySource: 'PLATE.py', sources: ['PLATE.py'], archive: 'builds/one' },
      new Map([['PLATE.step', Buffer.from('current')]]), null);
    const parts = await (await f.send(root.id + '/parts', 'GET')).json();
    assert.equal(parts.length, 2);
    assert.equal(parts[1].currentRevision, current.id);
    assert.equal(parts[1].partId, part.partId);
    const files = await (await f.send(part.id + '/files', 'GET')).json();
    assert.deepEqual(files.map((file: { path: string }) => file.path).sort(), ['PLATE.py', 'PLATE.step']);
    assert.equal(await (await f.send(part.id + '/file?path=PLATE.step', 'GET')).text(), 'current');
    const url = part.id + '/publications/' + current.id + '/restore';
    const payload = { requestId: 'restore', baseRevision: current.id, partId: part.partId };
    assert.equal((await f.send(url, 'POST', { ...payload, partId: 'other' })).status, 409);
    assert.equal((await f.send(url, 'POST', payload)).status, 200);
    assert.equal((await f.send(url, 'POST', payload)).status, 200);
    assert.equal((await (await f.send(part.id + '/publications', 'GET')).json()).length, 2);
    assert.equal((await f.send(part.id + '/builds', 'POST', { ...payload, source: 'PLATE.py', expectedSource: 'original' })).status, 409);
    assert.equal((await f.send(part.id + '/file', 'PUT', { path: 'PLATE V2.py', text: 'duplicate' })).status, 409);
  } finally { await f.cleanup(); }
});

test('the part list reports updatedAt, published and the latest structural and thermal run of each part', async () => {
  const f = await appFixture();
  try {
    const root = await f.store.createProject('装配'), a = await f.store.createPart(root.id, 'shaft'), b = await f.store.createPart(root.id, 'gear');
    const run = (dir: string, id: string, state: string, createdAt: string) => write(path.join(dir, id, 'run.json'), JSON.stringify({ id, state, createdAt }));
    await write(path.join(f.store.workspace(root.id), 'parametric', 'published.json'), '{}');
    await write(path.join(f.store.workspace(a.id), 'shaft.step'), 'step');
    // A STEP that only exists as a solver snapshot does not count as published.
    await run(path.join(f.store.workspace(b.id), 'structural'), '00000000-0000-4000-8000-000000000001', 'succeeded', '2026-01-01T00:00:00.000Z');
    await write(path.join(f.store.workspace(b.id), 'structural', '00000000-0000-4000-8000-000000000001', 'source.step'), 'step');
    // The latest record wins; a running record without a live worker was interrupted.
    await run(path.join(f.store.workspace(b.id), 'structural'), '00000000-0000-4000-8000-000000000002', 'running', '2026-02-01T00:00:00.000Z');
    await run(path.join(f.store.projectRoot(a.id), 'thermal'), '00000000-0000-4000-8000-000000000003', 'failed', '2026-01-01T00:00:00.000Z');
    await run(path.join(f.store.projectRoot(a.id), 'thermal'), '00000000-0000-4000-8000-000000000004', 'succeeded', '2026-02-01T00:00:00.000Z');
    await new History(f.store).snapshot(b.id, 'v1');
    const response = await f.send(`${root.id}/parts`, 'GET');
    assert.equal(response.status, 200);
    const parts = await response.json() as { slug: string; updatedAt: string; published: boolean; structural?: string; thermal?: string }[];
    assert.deepEqual(parts.map(p => [p.slug, p.published, p.structural, p.thermal]).sort(), [['default', true, undefined, undefined], ['gear', false, 'failed', undefined], ['shaft', true, undefined, 'succeeded']]);
    const record = await f.store.project(b.id), gear = parts.find(p => p.slug === 'gear')!;
    assert.ok(Number.isFinite(Date.parse(gear.updatedAt)) && gear.updatedAt >= record.updatedAt);
    assert.equal((await f.send(`${a.id}/parts`, 'GET')).status, 400);
  } finally { await f.cleanup(); }
});

test('renaming a part changes only its display name and keeps names unique', async () => {
  const f = await appFixture();
  try {
    const root = await f.store.createProject('装配'), a = await f.store.createPart(root.id, 'shaft'), b = await f.store.createPart(root.id, 'gear');
    const before = await f.store.parts(root.id);
    const ok = await f.send(`${root.id}/parts/shaft`, 'PATCH', { name: '  主轴  ' });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { id: a.id, slug: 'shaft', name: '主轴' });
    assert.ok(f.emitted.includes(`${root.id}:parts_changed`));
    assert.deepEqual(await f.store.parts(root.id), before.map(p => p.id === a.id ? { ...p, name: '主轴' } : p));
    assert.equal((await f.send(`${root.id}/parts/shaft`, 'PATCH', { name: '主轴' })).status, 200);
    assert.equal((await f.send(`${root.id}/parts/gear`, 'PATCH', { name: '主轴' })).status, 409);
    assert.equal((await f.send(`${root.id}/parts/gear`, 'PATCH', { name: '默认零件' })).status, 409);
    assert.equal((await f.send(`${root.id}/parts/gear`, 'PATCH', { name: '   ' })).status, 400);
    assert.equal((await f.send(`${root.id}/parts/gear`, 'PATCH', { name: 'x'.repeat(61) })).status, 400);
    assert.equal((await f.send(`${root.id}/parts/gear`, 'PATCH', {})).status, 400);
    assert.equal((await f.send(`${root.id}/parts/nope`, 'PATCH', { name: 'n' })).status, 404);
    const defaultRename = await f.send(`${root.id}/parts/default`, 'PATCH', { name: '总装' });
    assert.equal(defaultRename.status, 400);
    assert.match((await defaultRename.json()).error, /默认零件不能重命名/);
    assert.equal((await f.send(`${a.id}/parts/gear`, 'PATCH', { name: 'n' })).status, 400);
    assert.equal(b.slug, 'gear');
  } finally { await f.cleanup(); }
});

test('deleting a part moves only its folder and record to trash, where it can be restored', async () => {
  const f = await appFixture();
  try {
    const root = await f.store.createProject('装配'), a = await f.store.createPart(root.id, 'shaft'), b = await f.store.createPart(root.id, 'gear');
    const rootWs = f.store.workspace(root.id), aWs = f.store.workspace(a.id), bWs = f.store.workspace(b.id);
    await write(path.join(rootWs, 'model.step'), 'root'); await write(path.join(aWs, 'shaft.step'), 'shaft'); await write(path.join(bWs, 'gear.step'), 'gear');
    await new History(f.store).snapshot(a.id, 'v1');
    await f.send(`${root.id}/parts/shaft`, 'PATCH', { name: '主轴' });
    const beforeDelete = await f.store.parts(root.id);
    f.emitted.length = 0;

    const refusedDefault = await f.send(`${root.id}/parts/default`, 'DELETE');
    assert.equal(refusedDefault.status, 400);
    assert.equal((await f.send(`${a.id}/parts/gear`, 'DELETE')).status, 400);
    assert.equal((await f.send(`${root.id}/parts/nope`, 'DELETE')).status, 404);
    const release = f.store.acquire(a.id);
    assert.equal((await f.send(`${root.id}/parts/shaft`, 'DELETE')).status, 409);
    release();
    assert.deepEqual(f.emitted, []);

    const response = await f.send(`${root.id}/parts/shaft`, 'DELETE');
    assert.equal(response.status, 200);
    const { trash } = await response.json();
    assert.deepEqual(f.emitted, [`${root.id}:parts_changed`]);
    assert.deepEqual((await f.store.parts(root.id)).map(p => p.slug), ['default', 'gear']);
    await assert.rejects(fs.access(aWs));
    await assert.rejects(f.store.project(a.id));
    assert.equal(await fs.readFile(path.join(rootWs, 'model.step'), 'utf8'), 'root');
    assert.equal(await fs.readFile(path.join(bWs, 'gear.step'), 'utf8'), 'gear');
    assert.equal((await f.store.project(b.id)).slug, 'gear');

    // Recovery: the folder and the record (name, history) wait in the trash and move straight back.
    const dir = trash;
    assert.equal(path.dirname(path.dirname(dir)), f.store.projectsDir);
    assert.equal(await fs.readFile(path.join(dir, 'workspace', 'shaft.step'), 'utf8'), 'shaft');
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'record', 'project.json'), 'utf8')).name, '主轴');
    assert.equal((await fs.readdir(path.join(dir, 'record', 'history'))).includes('index.json'), true);
    await fs.rename(path.join(dir, 'workspace'), aWs); await fs.rename(path.join(dir, 'record'), f.store.projectRoot(a.id));
    assert.deepEqual(await f.store.parts(root.id), beforeDelete);
    assert.equal(await fs.readFile(path.join(aWs, 'shaft.step'), 'utf8'), 'shaft');
    assert.equal((await new History(f.store).list(a.id)).length, 1);
  } finally { await f.cleanup(); }
});

test('the published root name opens the original and is reserved for rename and derivation', async () => {
  const f = await appFixture();
  try {
    const { id } = await f.store.createProject('支架'), history = new History(f.store);
    const names = async () => (await (await f.send(id + '/parts', 'GET')).json()).map((p: { name: string }) => p.name);
    assert.deepEqual(await names(), ['默认零件']);
    await fs.writeFile(path.join(f.store.workspace(id), 'PLATE.py'), 'source');
    await history.publish(id, { requestId: 'first', archive: 'builds/test', primarySource: 'PLATE.py', sources: ['PLATE.py'] }, new Map([['PLATE.step', Buffer.from('new')]]), null);
    assert.deepEqual(await names(), ['PLATE']);
    const root = await f.store.project(id);
    const before = await fs.readdir(f.store.workspace(id));
    for (const name of ['PLATE', 'plate', ' Plate ']) {
      const part = await (await f.send(id + '/parts', 'POST', { name })).json();
      assert.deepEqual(part, { id, partId: root.partId, slug: 'default', name: 'PLATE' });
    }
    assert.deepEqual(await fs.readdir(f.store.workspace(id)), before);
    assert.deepEqual(await names(), ['PLATE']);
    assert.equal((await f.send(id + '/parts', 'POST', { name: 'plate', derivedFrom: root.partId })).status, 409);
    await f.store.createPart(id, 'BRACKET');
    assert.equal((await f.send(id + '/parts/bracket', 'PATCH', { name: 'Plate' })).status, 409);
    assert.deepEqual(await names(), ['PLATE', 'BRACKET']);
  } finally { await f.cleanup(); }
});

test('part relations survive session changes, guard unpinned publication and clear explicitly', async () => {
  const f=await appFixture()
  try {
    const {id,partId}=await f.store.createProject('shared')
    for(const sessionId of ['one','two']) assert.equal((await f.send(id+'/target','POST',{partId,sessionId,part:'default',revision:null})).status,200)
    const anchors=['A','B'].map((name,i)=>({name,point:[i,20,0],direction:[0,-1,0]}))
    const item={a:'A',b:'B',axis:'y',mm:2,tolerance:0.01,evidence:'fixture',toleranceSource:'fixture'}
    const writePlan=(sessionId:string,version:number,offsets:object[],changeReason?:string)=>f.send(id+'/relations','POST',
      {partId,sessionId,version,baseRevision:null,mode:'step',relations:{anchors,offsets},changeReason})
    assert.equal((await writePlan('one',0,[item,item])).status,200)
    const target=await (await f.send(id+'/target?client=two','GET')).json()
    assert.equal(target.relations.step.offsets.length,1)
    assert.equal((await writePlan('two',0,[],'obsolete')).status,409)
    assert.equal((await writePlan('two',1,[{...item,mm:7}],'resize')).status,200)
    const publish=()=>new History(f.store).publish(id,{requestId:'one',primarySource:'a.py',sources:[],archive:'builds/a'},new Map([['p.stl',Buffer.from('fixture')]]),null)
    await assert.rejects(publish(),/未生成 STEP/)
    assert.equal((await writePlan('one',2,[])).status,409)
    assert.equal((await writePlan('one',2,[],'confirmed removal')).status,200)
    await publish()
  } finally { await f.cleanup() }
})

test('new target is exclusive, never reuses a reference and cannot replace a binding', async () => {
  const f = await appFixture();
  try {
    const root = await f.store.createProject('housing');
    const old = await f.store.createPart(root.id, 'Bracket');
    const create = (name: string) => f.send(root.id + '/target/new', 'POST', { sessionId: 'fresh', name });
    assert.equal((await create('bracket')).status, 409);
    const read = async () => (await f.send(root.id + '/target?client=fresh', 'GET')).json();
    assert.equal(await read(), null);
    const results = await Promise.all([create('Lid'), create('Base')]);
    assert.equal(results.filter(r => r.status === 201).length, 1);
    const part = await results.find(r => r.status === 201)!.json();
    assert.notEqual(part.partId, old.partId);
    assert.equal((await read()).partId, part.partId);
    assert.equal((await create('Another')).status, 409);
    assert.equal((await f.store.parts(root.id)).length, 3);
  } finally { await f.cleanup(); }
});

test('constraint review measures a frozen publication, rejects stale runs and keeps references open', async () => {
  const f = await appFixture();
  try {
    const part = await f.store.createProject('review'), id = part.id, history = new History(f.store);
    await fs.writeFile(path.join(f.store.workspace(id), 'body.py'), 'source');
    const step = await fs.readFile(new URL('./fixtures/stepped-boss.step', import.meta.url));
    const publish = (requestId: string, base: string | null, bytes: Buffer) => history.publish(id,
      { requestId, archive: 'builds/'+requestId, primarySource:'body.py', sources:['body.py'] }, new Map([['body.step',bytes]]),base);
    const first = await publish('first',null,step);
    const review = (requestId:string, rows:string[]) => f.send(id+'/constraint-review','POST',{partId:part.partId, requestId,rows});
    const row = '中心孔 · 贯通直径 12 mm';
    const result = await (await review('first',[row,'中心孔 · 直径 13 mm','未指定 · 直径 12 mm','【参考】同心'])).json();
    assert.equal(result.revision,first.id);
    assert.deepEqual(result.checks.map((c:{status:string})=>c.status),['pass','fail','unknown']);
    assert.equal(result.references.length,1);
    assert.equal(result.accepted,false);
    assert.equal((await (await review('first',[row])).json()).accepted,true);
    assert.equal((await (await review('first',['【参考】同心'])).json()).accepted,false);
    await publish('second',first.id,Buffer.from('invalid'));
    assert.equal((await review('first',[row])).status,409);
    const broken = await (await review('second',[row])).json();
    assert.equal(broken.accepted,false);
    assert.equal(broken.unknown,1);
  } finally { await f.cleanup(); }
});
