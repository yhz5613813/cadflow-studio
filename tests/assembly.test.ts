import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.js';
import { partFile, validateAssembly } from '../server/assembly.js';
import { scanArtifacts } from '../server/storage.js';
import type { AssemblyView } from '../shared/types.js';

const write = async (file: string, text: string) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); };
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'castudio-assembly-'));
  const { app, store, events, history } = await createApp(dir);
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const emitted: string[] = [], emit = events.emit.bind(events);
  events.emit = (project, type, data) => { emitted.push(`${project}:${type}`); emit(project, type, data); };
  const root = await store.createProject('装配'), shaft = await store.createPart(root.id, 'shaft');
  await write(path.join(store.workspace(root.id), 'base.step'), 'root step');
  await write(path.join(store.workspace(shaft.id), 'cad', 'shaft.stl'), 'shaft stl');
  const put = (id: string, body: unknown) => fetch(`${base}api/projects/${id}/assembly`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const view = async (id: string) => await (await fetch(`${base}api/projects/${id}/assembly`)).json() as AssemblyView;
  return { base, store, root, shaft, history, emitted, put, view, cleanup: async () => { events.dispose(); await new Promise(resolve => server.close(resolve)); await fs.rm(dir, { recursive: true, force: true }); } };
}
const component = (over: Record<string, unknown> = {}) => ({ id: 'c1', part: 'shaft', path: 'cad/shaft.stl', position: [0, 0, 10], rotation: [0, 90, 0], ...over });

const require = createRequire(import.meta.url);
const cubeFile = path.join(path.dirname(require.resolve('occt-import-js')), '../test/testfiles/simple-basic-cube/cube.stp');
const label = '底板-连接件😀';

test('named parametric STEP export is ASCII and its product and shape names round-trip through the viewer importer',async()=>{
  const f=await fixture();
  try {
    const source='parametric/exports/run/plate.step', input=await fs.readFile(cubeFile,'utf8');
    await f.store.renamePart(f.root.id,f.shaft.slug,label);
    const workspace=f.store.workspace(f.shaft.id);
    await write(path.join(workspace,source),input);
    const url=f.base+'api/projects/'+f.shaft.id+'/export-step?path=';
    const response=await fetch(url+source);assert.equal(response.status,200);
    const bytes=Buffer.from(await response.arrayBuffer());
    assert.ok(bytes.every(b=>b<128));
    const output=bytes.toString('ascii');
    const encoded='\\X2\\5E95677F\\X0\\-\\X2\\8FDE63A54EF6D83DDE00\\X0\\';
    assert.ok(output.includes("PRODUCT('"+encoded+"','"+encoded+"'"));
    assert.ok(output.includes("ADVANCED_BREP_SHAPE_REPRESENTATION('"+encoded+"'"));
    const occt=await require('occt-import-js')();
    const result=occt.ReadStepFile(bytes,null);
    assert.equal(result.root.children[0].name,label);assert.equal(result.meshes[0].name,label);
    const imported='imports/upload/cube.stp';
    await write(path.join(workspace,imported),input);
    assert.deepEqual(Buffer.from(await (await fetch(url+imported)).arrayBuffer()),Buffer.from(input));
  } finally {await f.cleanup();}
});

test('assembly STEP has separately named products and placed occurrences', {skip:!process.env.STUDIO_TEST_OCP_PYTHON},async()=>{
  const f=await fixture();
  try {
    await write(path.join(f.store.root,'parametric-runtime.json'),JSON.stringify({python:process.env.STUDIO_TEST_OCP_PYTHON}));
    await f.store.renamePart(f.root.id,f.shaft.slug,label);
    await write(path.join(f.store.workspace(f.shaft.id),'cad/shaft.step'),await fs.readFile(cubeFile,'utf8'));
    const instance='安装位😀',a=component({path:'cad/shaft.step',name:instance});
    const response=await f.put(f.root.id,{etag:(await f.view(f.root.id)).etag,assembly:{version:1,components:[a,{...a,id:'c2',name:'第二件',position:[100,0,10]}]}});
    assert.equal(response.status,200);
    const exported=await fetch(f.base+'api/projects/'+f.root.id+'/export-step?path=assembly.json');
    const bytes=Buffer.from(await exported.arrayBuffer());assert.equal(exported.status,200,bytes.toString().slice(-1500));assert.ok(bytes.every(b=>b<128));
    const text=bytes.toString().replace(/\\X2\\([0-9A-F]+)\\X0\\/g,(_,hex)=>Buffer.from(hex,'hex').swap16().toString('utf16le'));
    assert.ok(text.includes("PRODUCT('"+label+"','"+label+"'"));
    assert.ok(text.includes("ADVANCED_BREP_SHAPE_REPRESENTATION('"+label+"'"));
    assert.match(text,/NEXT_ASSEMBLY_USAGE_OCCURRENCE\('[^']*','安装位😀'/);
    const result=(await require('occt-import-js')()).ReadStepFile(bytes,null);
    assert.equal(result.success,true);assert.equal(result.meshes.length,2);
    const minX=(mesh:any)=>mesh.attributes.position.array.reduce((min:number,x:number,i:number)=>i%3===0?Math.min(min,x):min,Infinity);
    const [first,second]=result.meshes.map(minX);assert.ok(Math.abs(Math.abs(second-first)-100)<1e-3);
  } finally {await f.cleanup();}
});

test('multiple published references survive republish and assembly history restore without following disk', async () => {
  const f = await fixture();
  try {
    const { root, shaft, history, store } = f;
    const hub = await store.createPart(root.id, 'hub');
    const publish = (id: string, body: string, base: string | null = null) => history.publish(id,
      { requestId: body, archive: body, primarySource: 'model.py', sources: [] },
      new Map([['model.step', Buffer.from(body)]]), base);
    const first = await publish(shaft.id, 'shaft-v1'), second = await publish(hub.id, 'hub-v1');
    const references = [{ part: shaft.slug, partId: shaft.partId, revision: first.id }, { part: hub.slug, partId: hub.partId, revision: second.id }];
    const components = references.map((pin, i) => component({ ...pin, id: 'c' + i, path: 'model.step' }));
    const body = { partId: root.partId, baseRevision: null, references, etag: (await f.view(root.id)).etag, assembly: { version: 1, components } };
    assert.equal((await f.put(root.id, { ...body, references: references.slice(1) })).status, 409);
    assert.equal((await f.put(root.id, { ...body, baseRevision: first.id })).status, 409);
    assert.equal((await f.put(root.id, body)).status, 200);
    const saved = (await history.list(root.id))[0];
    const newer = await publish(shaft.id, 'shaft-v2', first.id);
    const url = f.base + 'api/projects/' + root.id + '/parts/shaft/reference?partId=' + shaft.partId + '&revision=' + first.id;
    const info = await (await fetch(url)).json() as { revision: string; currentRevision: string };
    assert.equal(info.revision, first.id);
    assert.equal(info.currentRevision, newer.id);
    assert.equal((await fetch(url + '&path=other.step')).status, 422);
    assert.equal((await fetch(url.replace(shaft.partId!, hub.partId!))).status, 409);
    const etag = (await f.view(root.id)).etag;
    assert.equal((await f.put(root.id, { etag, assembly: { version: 1, components: [component({ id: 'c0', path: 'model.step' })] } })).status, 409);
    assert.equal((await f.put(root.id, { etag, assembly: { version: 1, components: [] } })).status, 200);
    await history.restore(root.id, saved.id, (await history.compare(root.id, saved.id)).fingerprint);
    const restored = await f.view(root.id);
    assert.equal(restored.etag, etag);
    for (const [i, c] of restored.components.entries()) {
      assert.equal(c.revision, references[i].revision);
      assert.equal(await (await fetch(f.base + c.url)).text(), i ? 'hub-v1' : 'shaft-v1');
    }
    assert.equal((await fetch(f.base + restored.components[0].url.replace(first.id, second.id))).status, 409);
    assert.equal((await f.put(root.id, { ...body, etag, references: [] })).status, 200);
    const target = await publish(root.id, 'target-v1');
    assert.equal((await f.put(root.id, { etag, assembly: { version: 1, components: [] } })).status, 200);
    const restore = { etag: (await f.view(root.id)).etag, restoreRevision: saved.id, references: [], partId: root.partId, baseRevision: target.id };
    assert.equal((await f.put(root.id, restore)).status, 200);
    assert.equal((await f.view(root.id)).etag, etag);
    assert.equal((await history.publications(root.id))[0].id, target.id);
    assert.equal((await f.put(root.id, restore)).status, 409);
  } finally { await f.cleanup(); }
});

test('assembly validation names the first bad field and drops unknown keys', () => {
  assert.deepEqual(validateAssembly({ version: 1, components: [{ ...component(), extra: 1 }] }), { version: 1, components: [component()] });
  for (const [value, pattern] of [
    [{ version: 2, components: [] }, /version/],
    [{ version: 1 }, /components/],
    [{ version: 1, components: [component(), component()] }, /components\[1\]\.id/],
    [{ version: 1, components: [component({ part: 'Bad_Slug' })] }, /part/],
    [{ version: 1, components: [component({ path: 'notes.md' })] }, /path/],
    [{ version: 1, components: [component({ revision: 'bad' })] }, /revision/],
    [{ version: 1, components: [component({ partId: 'bad' })] }, /partId/],
    [{ version: 1, components: [component({ position: [0, 0] })] }, /position/],
    [{ version: 1, components: [component({ rotation: [0, 0, Infinity] })] }, /rotation/],
    [{ version: 1, components: [component({ visible: 'yes' })] }, /visible/],
  ] as const) assert.throws(() => validateAssembly(value), (error: Error & { status?: number }) => error.status === 422 && pattern.test(error.message));
});

test('nested local frames compose in the viewer and edits preserve parents, sibling poses and revision history', async t=>{
  const f=await fixture();
  t.after(f.cleanup);
  const {id}=f.root;
  const nested={version:2,components:[{id:'Frame',rotation:[0,0,90],position:[10,20,30],children:[
    {id:'Rack',rotation:[0,90,0],position:[3,0,0],children:[
      component({id:'Shaft',position:[0,0,7],rotation:[36,90,-23]}),
      component({id:'Twin',position:[1,2,3],rotation:[12,23,34]})]}]}]};
  const save=async(assembly:unknown)=>f.put(id,{etag:(await f.view(id)).etag,assembly});
  assert.equal((await save(nested)).status,200);
  const view=await f.view(id);
  assert.deepEqual(view.components[0].groupPath,['Frame','Rack']);
  assert.deepEqual(view.layout,nested);
  const near=(v:number[],expected:number[])=>v.forEach((n,i)=>assert.ok(Math.abs(n-expected[i])<1e-8, v.join(',')));
  near(view.components[0].position,[10,30,30]);
  view.components[0].position=[10,35,30];
  view.components[0].id='shaft';
  assert.equal((await save({version:1,components:view.components})).status,200);
  const saved=JSON.parse(await fs.readFile(path.join(f.store.workspace(id),'assembly.json'),'utf8'));
  assert.equal(saved.version,2);
  const pair=saved.components[0].children[0].children;
  near(pair[0].position,[0,0,12]);
  assert.equal(pair[0].id,'shaft');
  assert.deepEqual(pair[0].rotation,[36,90,-23]);
  assert.deepEqual(pair[1],nested.components[0].children[0].children[1]);
  assert.equal((await save({...nested,extra:true})).status,422);
  assert.equal((await save({version:2,components:[component({id:'..'})]})).status,422);
  assert.equal((await save({version:2,components:[{...component({id:'trim'}),childrenn:[]}]})).status,422);
  near((await f.view(id)).components[0].position,[10,35,30]);
  pair[1].id='frame';
  assert.equal((await save(saved)).status,422);
  assert.equal((await f.view(id)).components.length,2);
});

test('cross-part references resolve inside the target part only', async () => {
  const f = await fixture();
  try {
    assert.equal(await partFile(f.store, f.root.id, 'shaft', 'cad/shaft.stl'), path.join(f.store.workspace(f.shaft.id), 'cad', 'shaft.stl'));
    assert.equal(await partFile(f.store, f.root.id, 'default', 'base.step'), path.join(f.store.workspace(f.root.id), 'base.step'));
    await assert.rejects(partFile(f.store, f.root.id, 'shaft', '../../base.step'), (e: Error & { status?: number }) => e.status === 400);
    await assert.rejects(partFile(f.store, f.root.id, 'x', '../../base.step'), (e: Error & { status?: number }) => e.status === 400);
    await assert.rejects(partFile(f.store, f.root.id, 'nope', 'a.step'), (e: Error & { status?: number }) => e.status === 404);
    const read = await fetch(`${f.base}api/projects/${f.root.id}/parts/shaft/file?path=${encodeURIComponent('cad/shaft.stl')}`);
    assert.equal(read.status, 200); assert.equal(await read.text(), 'shaft stl');
    assert.equal((await fetch(`${f.base}api/projects/${f.root.id}/parts/shaft/file?path=${encodeURIComponent('../base.step')}`)).status, 400);
    assert.equal((await fetch(`${f.base}api/projects/${f.shaft.id}/parts/default/file?path=base.step`)).status, 400);
  } finally { await f.cleanup(); }
});

test('an assembly is created and replaced with etag concurrency, resolves component URLs and flags missing files', async () => {
  const f = await fixture();
  try {
    const empty = await f.view(f.root.id);
    assert.deepEqual([empty.exists, empty.components], [false, []]);
    const assembly = { version: 1, components: [component(), component({ id: 'c2', part: 'default', path: 'base.step', name: '底座' }), component({ id: 'c3', path: 'gone.step' })] };
    const created = await f.put(f.root.id, { etag: empty.etag, assembly });
    assert.equal(created.status, 200);
    const value = await created.json() as AssemblyView;
    assert.equal(value.exists, true);
    assert.deepEqual(value.components.map(c => [c.id, c.missing === undefined]), [['c1', true], ['c2', true], ['c3', false]]);
    assert.match(value.components[2].missing!, /gone\.step/);
    assert.equal(await (await fetch(f.base + value.components[0].url)).text(), 'shaft stl');
    assert.ok(f.emitted.includes(`${f.root.id}:artifacts_changed`));
    // assembly.json is listed as a viewable CAD model of its part.
    assert.deepEqual((await scanArtifacts(f.store.workspace(f.root.id))).find(a => a.path === 'assembly.json')?.kind, 'model');
    // A stale etag is a conflict; the stored assembly stays.
    const stale = await f.put(f.root.id, { etag: empty.etag, assembly: { version: 1, components: [] } });
    assert.equal(stale.status, 409);
    assert.equal((await f.view(f.root.id)).components.length, 3);
    // So is a held project lock.
    const release = f.store.acquire(f.root.id, '运行热仿真');
    const locked = await f.put(f.root.id, { etag: value.etag, assembly: { version: 1, components: [] } });
    release();
    assert.equal(locked.status, 409);
    assert.match((await locked.json()).error, /运行热仿真/);
    assert.equal((await f.put(f.root.id, { etag: value.etag, assembly: { version: 1, components: [component({ position: [1] })] } })).status, 422);
    // A part has its own assembly.json; components may reference any part.
    const partView = await f.view(f.shaft.id);
    assert.equal(partView.exists, false);
    assert.equal((await f.put(f.shaft.id, { etag: partView.etag, assembly: { version: 1, components: [component({ part: 'default', path: 'base.step' })] } })).status, 200);
    assert.equal((await f.view(f.shaft.id)).components[0].missing, undefined);
    // A damaged file is reported on read and can still be replaced by its text etag.
    await write(path.join(f.store.workspace(f.shaft.id), 'assembly.json'), '{');
    assert.equal((await fetch(`${f.base}api/projects/${f.shaft.id}/assembly`)).status, 422);
    const { createHash } = await import('node:crypto');
    assert.equal((await f.put(f.shaft.id, { etag: createHash('sha256').update('{').digest('hex'), assembly: { version: 1, components: [] } })).status, 200);
  } finally { await f.cleanup(); }
});
