import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { createApp } from '../server/app.js';
import { NativePlugins, type NativeComponent, type NativeInput } from '../server/native-plugins.js';
import { modelRecord } from '../server/native-export.js';
import { jsonWrite } from '../server/storage.js';

// The test provider returns the actual inputs supplied by exportRoutes in a ZIP.
// NativePlugins discovers it from this test's private data root, without a CAD runtime.
const provider = 'assembly-test';
const entry = `
import { zipSync } from ${JSON.stringify(import.meta.resolve('fflate'))};
import { readFile } from 'node:fs/promises';
import path from 'node:path';
export function createProvider(host) {
  return {
    async actions(input) {
      const actions = input?.source === 'assembly.json' ? ['assembly','assembly-geometry','inspect'] : input ? ['inspect'] : [];
      return {offers: actions.map(id=>({id, label:id, detail:id==='inspect'?'JSON':'ZIP', source:true})), warnings:[]};
    },
    async exportModel(action, input, parameters) {
      if (action==='inspect-plate')
        return Buffer.from(JSON.stringify(await host.plateSpec(input.root,input.source,input.bytes,input.archive)));
      if (parameters.summary) input.reportAssembly(parameters.summary);
      if (parameters.fail) throw new host.HttpError(422,'Archive failed');
      if (action === 'inspect') {
        const part = input.resolveComponent
          ? await input.resolveComponent(JSON.parse(input.bytes.toString()).components[0].children[0]) : input;
        const record = await host.modelRecord(part.root, part.source, part.bytes, part.archive, part.readPublished);
        if (record?.observedParameters) {
          const wrapped = await host.modelRecord(part.root, part.source, part.bytes, part.archive, name=>part.readPublished(name));
          if (wrapped?.observedParameters || wrapped?.observedStock || wrapped?.observedControlAnalysis ||
              !wrapped?.legacyCapture || wrapped.design.nodes.some(n=>Object.keys(n.parameter_refs).length))
            throw new Error('An arbitrary reader received capture authority');
        }
        return Buffer.from(JSON.stringify({step: part.bytes.toString(), frozen: !!part.readPublished, record}));
      }
      const files = {};
      for (const leaf of JSON.parse(input.bytes.toString()).components[0].children) {
        const part = await input.resolveComponent(leaf);
        files[leaf.id + '.step'] = part.bytes;
        if (part.archive) {
          const manifest = part.archive + '/studio-build-manifest.json';
          files[leaf.id + '.json'] = part.readPublished
            ? await part.readPublished(manifest)
            : await readFile(path.join(part.root, manifest));
        }
        files[leaf.id + '.txt'] = Buffer.from(JSON.stringify({
          action, source: part.source, archive: part.archive, frozen: !!part.readPublished
        }));
      }
      return Buffer.from(zipSync(files));
    },
    async saveCopy(file) { return path.basename(file); }
  };
}`;

async function selection(endpoint:string, path:string, action:string) {
  const menu = await fetch(endpoint+'/actions?path='+encodeURIComponent(path));
  assert.equal(menu.status,200);
  const {offers,warnings} = await menu.json();
  const offer = offers.find((item:{provider:string;id:string})=>item.provider===provider && item.id===action);
  assert.ok(offer?.source,JSON.stringify(warnings));
  assert.match(offer.token,/^[a-f0-9]{64}$/);
  return {provider,path,action,token:offer.token};
}

async function inspectSource(endpoint:string, path:string) {
  const body = await selection(endpoint,path,'inspect');
  return fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
}

async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'castudio-assembly-provider-'));
  const {app, store, history, events} = await createApp(dir);
  const server = createServer(app);
  t.after(async () => {
    events.dispose();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(dir, {recursive: true, force: true});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const plugin = path.join(dir, 'native-plugins', provider);
  await jsonWrite(path.join(plugin, 'provider.json'), {
    id: provider, version: '1.0.0', apiVersion: 1, entry: 'provider.ts', settings: 'client/settings.json',
    resources: [], format: 'CATPart', actionFormats: {assembly: 'zip', 'assembly-geometry': 'zip'},
  });
  await jsonWrite(path.join(plugin, 'client/settings.json'), {});
  await jsonWrite(path.join(plugin, 'config.json'), {});
  await jsonWrite(path.join(plugin, 'package.json'), {type: 'module'});
  await fs.writeFile(path.join(plugin, 'provider.ts'), entry);

  const root = await store.createProject('machine');
  const product = await store.createPart(root.id, 'drive'), shaft = await store.createPart(root.id, 'shaft');
  const workspace = store.workspace(product.id), parts = store.workspace(shaft.id);
  await fs.writeFile(path.join(store.workspace(root.id), 'base.step'), 'root base');
  await fs.writeFile(path.join(parts, 'private.step'), 'snapshot file outside publication formats');
  const publish = async (name: string, base: string | null) => {
    const run = randomUUID(), archive = 'builds/' + run;
    await jsonWrite(path.join(parts, archive, 'studio-build-manifest.json'), {name});
    return history.publish(shaft.id, {requestId: run, archive, primarySource: 'shaft.py', sources: []},
      new Map([['shaft.step', Buffer.from(name)]]), base);
  };
  const first = await publish('first', null), second = await publish('second', first.id);
  await jsonWrite(path.join(parts, first.archive, 'studio-build-manifest.json'), {name: 'overwritten'});
  await fs.writeFile(path.join(parts, 'shaft.step'), 'draft');
  const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/projects/' + product.id + '/native-export';
  const post = (body: object, suffix = '', signal?:AbortSignal) => fetch(endpoint + suffix, {method: 'POST',signal,
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({provider, ...body})});
  const pose = {position: [0, 0, 0], rotation: [0, 0, 0]};
  const write = (leaves: object[]) => jsonWrite(path.join(workspace, 'assembly.json'), {version: 2,
    components: [{id: 'subassembly', ...pose, children: leaves.map(leaf => ({...pose, part: shaft.slug, path: 'shaft.step', ...leaf}))}]});
  return {store,root,history, workspace, parts, product, shaft, first, second, endpoint, post, write};
}

type Scenario=Awaited<ReturnType<typeof fixture>>;
async function inFlight(t:TestContext, scene:Scenario, includeHidden=0, summary?:object, signal?:AbortSignal) {
  const {endpoint,post}=scene;
  let resume!:()=>void, entered!:()=>void;
  const paused=new Promise<void>(resolve=>{entered=resolve;});
  const proceed=new Promise<void>(resolve=>{resume=resolve;});
  t.after(resume);
  let repeat=false;
  const seen:NativeInput[]=[];
  const exportModel=t.mock.fn(async (_action:string,input:NativeInput)=>{
    const items:Array<NativeComponent & {visible?:boolean}>=JSON.parse(input.bytes.toString()).components[0].children;
    for (const item of items) {
      if (item.visible===false && !includeHidden) continue;
      seen.push(await input.resolveComponent!(item));
    }
    entered();
    await proceed;
    if (summary) input.reportAssembly!({localSegments:0,localSegmentOccurrences:0,manualBoreOccurrences:0,reportedUnboundParameters:0,...summary});
    if (repeat) await input.resolveComponent!(items[0]);
    return Buffer.from('assembly archive');
  });
  const provider='coserve-catia', action='assembly';
  t.mock.method(NativePlugins.prototype,'list',async()=>[{id:provider,enabled:true}]);
  t.mock.method(NativePlugins.prototype,'load',async()=>({format:'CATPart',actionFormats:new Map([[action,'zip']]),
    provider:{actions:async()=>({offers:[{id:action,source:true}],warnings:[]}),exportModel}}));
  const menu=await (await fetch(endpoint+'/actions?path=assembly.json')).json();
  assert.ok(menu.offers[0]?.token,JSON.stringify(menu.warnings));
  const response=post({provider,action,path:'assembly.json',token:menu.offers[0].token,parameters:{includeHidden}},'',signal);
  const early=await Promise.race([paused,response]);
  if (early) assert.fail(await early.text());
  return {seen,finish:async (again=false)=>{
    repeat=again;
    resume();
    const result=await response;
    assert.equal(exportModel.mock.callCount(),1);
    return result;
  }};
}

for (const [name,includeHidden,hidden,report,valid] of [
  ['omitted',0,true,{visibility:'visible-only',hiddenCount:2},true],
  ['preserved',1,true,{visibility:'keep-hidden',hiddenCount:2},true],
  ['no hidden source',0,false,{visibility:'visible-only',hiddenCount:2},false],
  ['wrong policy',1,true,{visibility:'visible-only',hiddenCount:2},false],
  ['definition count',0,true,{visibility:'visible-only',hiddenCount:1},false],
  ['missing policy',0,true,{hiddenCount:2},false],
  ['missing count',1,true,{visibility:'keep-hidden'},false],
  ['unknown',1,true,{},false],
] as const) {
  test('assembly summary reports only confirmed hidden occurrences: '+name,async t=>{
    const scene=await fixture(t);
    await scene.write([{id:'visible'},{id:'left',visible:!hidden},{id:'right',visible:!hidden}]);
    const {finish}=await inFlight(t,scene,includeHidden,report);
    const response=await finish();
    assert.equal(response.status,201);
    assert.deepEqual((await response.json()).assemblySummary,{localSegments:0,localSegmentOccurrences:0,
      manualBoreOccurrences:0,reportedUnboundParameters:0,...(valid && report)});
  });
}

test('CATIA releases the assembly and its leaves, skips hidden references and publishes once',async t=>{
  const scene=await fixture(t);
  const {store,write,shaft,first,product,root,history,endpoint,workspace}=scene;
  await write([{id:'current'},{id:'frozen',partId:shaft.partId,revision:first.id},
    {id:'base',part:'default',path:'base.step'},{id:'omitted',visible:false,part:'missing'}]);
  const {seen,finish}=await inFlight(t,scene);
  assert.deepEqual(seen.map(p=>p.bytes.toString()),['draft','first','root base']);
  for (const id of [root.id,shaft.id,product.id]) store.acquire(id)();
  const edit=await fetch(endpoint.replace('/native-export','/file'),{method:'PUT',
    headers:{'content-type':'application/json'},body:JSON.stringify({path:'draft.py',text:'saved'})});
  assert.equal(edit.status,200);
  const snapshot=history.snapshot.bind(history);
  let checkedCommit=false;
  t.mock.method(history,'snapshot',async (...args:Parameters<typeof snapshot>)=>{
    if (args[0]===product.id && args[2]==='after-save') {
      for (const id of [root.id,shaft.id,product.id]) assert.throws(()=>store.acquire(id),{status:409});
      checkedCommit=true;
    }
    return snapshot(...args);
  });
  const result=await finish(true);
  assert.equal(result.status,201);
  assert.ok(checkedCommit);
  assert.equal(await fs.readFile(path.join(workspace,(await result.json()).path),'utf8'),'assembly archive');
  assert.deepEqual((await history.list(product.id)).map(r=>r.kind),['after-save','after-save','before-save']);
});

test('CATIA does not lock or re-read an explicitly omitted definition at publication',async t=>{
  const scene=await fixture(t);
  const {store,root,write,shaft,parts}=scene;
  await write([{id:'visible',part:'default',path:'base.step'},{id:'hidden',visible:false}]);
  const release=store.acquire(shaft.id);
  try {
    const {finish,seen}=await inFlight(t,scene);
    assert.deepEqual(seen.map(p=>p.root),[store.workspace(root.id)]);
    await fs.writeFile(path.join(parts,'shaft.step'),'new version of hidden part');
    assert.equal((await finish()).status,201);
  } finally { release(); }
});

test('an unpublished live leaf restored to the same contents supersedes the in-flight selection',async t=>{
  const scene=await fixture(t);
  const {store,root,history,write}=scene;
  await write([{id:'visible',part:'default',path:'base.step'}]);
  const {finish}=await inFlight(t,scene);
  const release=store.acquire(root.id);
  try {
    const before=await history.snapshot(root.id,'same STEP');
    await history.restore(root.id,before.id,before.fingerprint);
  } finally { release(); }
  assert.equal((await finish()).status,409);
});

test('live plate dimensions are frozen for conversion even when another manifest owns the model record',async t=>{
  const scene=await fixture(t);
  const {store,parts,write}=scene;
  const probe=await new NativePlugins(store.root).load(provider);
  const dir='parametric/exports/current', source=dir+'/plate.step';
  const sha=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
  const source_sha256=sha('plate');
  const notebook_sha256=sha(await fs.readFile(new URL('../resources/parametric/templates/plate.py',import.meta.url)));
  await jsonWrite(path.join(parts,dir,'blank.build.json'),{source_sha256});
  await fs.writeFile(path.join(parts,source),'plate');
  const sidecar=(length:number)=>jsonWrite(path.join(parts,dir,'plate.build.json'),{source_sha256,notebook_sha256,
    schema_version:1,template:'plate',volume_mm3:length*40*6,
    parameters:{LENGTH:length,WIDTH:40,THICKNESS:6,HOLE_ROWS:0,HOLE_COLUMNS:0,HOLE_MARGIN:2,HOLE_DIAMETER:3}});
  await sidecar(80);
  await write([{id:'plate',path:source}]);
  const {seen:[leaf],finish}=await inFlight(t,scene);
  await sidecar(90);
  const captured=await probe.provider.exportModel('inspect-plate',leaf,{});
  assert.equal(JSON.parse(captured.toString()).LENGTH,80);
  assert.equal((await finish()).status,409);
});

for (const change of ['assembly','live','repeat','hidden','same-slug','pinned replacement','release']) {
  test('CATIA refuses stale assembly output after '+change,async t=>{
    const scene=await fixture(t);
    const {write,store,root,workspace,shaft,first,second,history,parts,product}=scene;
    const pinned={partId:shaft.partId,revision:first.id};
    if (change==='release') await fs.writeFile(path.join(parts,'shaft.step'),'second');
    await write([{id:'one',...(change==='pinned replacement' && pinned),visible:change!=='hidden',
      ...(change==='same-slug' && {path:'private.step'})}]);
    const {finish}=await inFlight(t,scene,change==='hidden' ? 1 : 0);
    if (change==='assembly') await write([{id:'changed'}]);
    else if (change==='same-slug' || change==='pinned replacement') {
      await store.deletePart(root.id,shaft.slug);
      const replacement=await store.createPart(root.id,shaft.name);
      assert.equal(replacement.id,shaft.id);
      assert.notEqual(replacement.partId,shaft.partId);
      await fs.writeFile(path.join(parts,'private.step'),'snapshot file outside publication formats');
    } else if (change==='release') {
      const requestId=randomUUID();
      await history.publish(shaft.id,{requestId,archive:'builds/'+requestId,primarySource:'shaft.py',sources:[]},
        new Map([['shaft.step',Buffer.from('second')]]),second.id);
    } else await fs.writeFile(path.join(parts,'shaft.step'),'changed');
    assert.equal((await finish(change==='repeat')).status,409);
    assert.deepEqual(await history.list(product.id),[]);
    await assert.rejects(fs.stat(path.join(workspace,'exports')),{code:'ENOENT'});
    store.acquire(shaft.id)();
    store.acquire(product.id)();
  });
}

test('a live component waits mid-batch without holding the assembly or the previous leaf',async t=>{
  const scene=await fixture(t);
  const {store,write,root,product,shaft}=scene;
  await write([{id:'first',part:'default',path:'base.step'},{id:'busy'}]);
  const release=store.acquire(shaft.id);
  const wait=store.waitForWriter.bind(store);
  const waiting=t.mock.method(store,'waitForWriter',(id:string,signal:AbortSignal)=>{
    assert.equal(id,shaft.id);
    store.acquire(root.id)();
    store.acquire(product.id)();
    const pending=wait(id,signal);
    release();
    return pending;
  });
  const {seen,finish}=await inFlight(t,scene);
  assert.equal(waiting.mock.callCount(),1);
  assert.equal(seen.length,2);
  assert.equal((await finish()).status,201);
});

test('disconnect cancels a live leaf wait before another component is handed to the provider',async t=>{
  const scene=await fixture(t);
  const {store,write,shaft,workspace}=scene;
  await write([{id:'busy'}]);
  const client=new AbortController(), release=store.acquire(shaft.id);
  const wait=store.waitForWriter.bind(store);
  let cancelled!:()=>void;
  const stopped=new Promise<void>(resolve=>{cancelled=resolve;});
  t.mock.method(store,'waitForWriter',async (id:string,signal:AbortSignal)=>{
    const pending=wait(id,signal);
    client.abort();
    await pending;
    if (signal.aborted) cancelled();
  });
  await assert.rejects(inFlight(t,scene,0,undefined,client.signal),{name:'AbortError'});
  await stopped;
  release();
  await assert.rejects(fs.stat(path.join(workspace,'exports')),{code:'ENOENT'});
});

test('a pinned definition reads through a writer and commit waits for successive writers',async t=>{
  const scene=await fixture(t);
  const {store,write,parts,shaft,first}=scene;
  await write([{id:'one',partId:shaft.partId,revision:first.id}]);
  const release=store.acquire(shaft.id);
  const {finish}=await inFlight(t,scene);
  await fs.writeFile(path.join(parts,'shaft.step'),'different draft');
  const wait=store.waitForWriter.bind(store);
  const calls:string[]=[];
  let next!:()=>void;
  t.mock.method(store,'waitForWriter',(id:string,signal:AbortSignal)=>{
    calls.push(id);
    const pending=wait(id,signal);
    if (id===shaft.id) {
      next=store.acquire(scene.product.id);
      release();
    } else {
      store.acquire(shaft.id)();
      next();
    }
    return pending;
  });
  assert.equal((await finish()).status,201);
  assert.deepEqual(calls,[shaft.id,scene.product.id]);
});

test('a failed partial ZIP write never exposes a final archive',async t=>{
  const scene=await fixture(t);
  await scene.write([{id:'one'}]);
  const {finish}=await inFlight(t,scene);
  const write=fs.writeFile.bind(fs);
  t.mock.method(fs,'writeFile',async (...args:Parameters<typeof fs.writeFile>)=>{
    if (String(args[0]).endsWith('.zip')) {
      await write(args[0],'partial');
      throw Object.assign(new Error('disk full'),{code:'ENOSPC'});
    }
    return write(...args);
  });
  assert.equal((await finish()).status,500);
  assert.deepEqual(await fs.readdir(path.join(scene.workspace,'exports','zip')),[]);
  assert.deepEqual(await scene.history.list(scene.product.id),[]);
});

test('a revoked private build pin invalidates an already consumed frozen CATIA definition',async t=>{
  const scene=await fixture(t);
  const {store,history,write,parts,shaft,second,workspace}=scene;
  const requestId=randomUUID(), archive='builds/'+requestId, script='import cadflow\n', source='shaft.step';
  const sha=(content:Buffer|string)=>createHash('sha256').update(content).digest('hex');
  const frame={origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]};
  const node=(id:string,op:string,params:object,...inputs:string[])=>({id,id_source:'auto',op,params,inputs,frame,parameter_refs:{}});
  const design_record={version:2,engine:'Model',parameters:[],root:'cut',nodes:[
    node('raw','box',{width:40,depth:28,height:14}),node('blank','fillet',{radius:1},'raw'),
    node('tool','cylinder',{radius:3,height:20}),node('cut','cut',{},'blank','tool'),
  ]};
  const stock={node:'blank',step:(await fs.readFile(new URL('./fixtures/stepped-boss.step',import.meta.url))).toString('base64')};
  const manifest={id:requestId,engine:'cadflow',source:'shaft.py',sourceHash:sha(script),source_sha256:sha('second'),
    design_status:'captured',design_record,design_capture:{version:1,analysis:4,parameters:[],stock}};
  await fs.writeFile(path.join(parts,'shaft.py'),script);
  await fs.writeFile(path.join(parts,source),'second');
  const file=path.join(parts,archive,'studio-build-manifest.json');
  await jsonWrite(file,manifest);
  const release=await history.publish(shaft.id,{requestId,archive,primarySource:'shaft.py',sources:['shaft.py']},
    new Map([[source,Buffer.from('second')]]),second.id);
  const run=path.join(store.projectRoot(shaft.id),archive,'run.json');
  await jsonWrite(run,{publishedRevision:release.id,archivedDesign:{manifestHash:sha(await fs.readFile(file))}});
  await write([{id:'pin',partId:shaft.partId,revision:release.id}]);
  const {seen:[leaf],finish}=await inFlight(t,scene);
  const record=()=>modelRecord(leaf.root,leaf.source,leaf.bytes,leaf.archive,leaf.readPublished);
  assert.deepEqual((await record())?.observedStock,stock);
  await jsonWrite(run,{publishedRevision:release.id});
  assert.equal((await record())?.observedStock,undefined);
  assert.equal((await finish()).status,409);
  await assert.rejects(fs.stat(path.join(workspace,'exports')),{code:'ENOENT'});
});

test('current and pinned STEP exports use the original manifest through repeated restores', async t => {
  const {history, workspace, parts, shaft, second, endpoint, product, write} = await fixture(t);
  const run = randomUUID(), archive = 'builds/' + run, source = 'shaft.step';
  const manifest = path.join(parts, archive, 'studio-build-manifest.json');
  const step = Buffer.from('published shaft'), revision = randomUUID();
  const source_sha256 = createHash('sha256').update(step).digest('hex');
  await fs.writeFile(path.join(parts, source), 'second');
  const script = '# ---- params: dimensions ----\nPitch = 7\n';
  const sidecar = 'shaft.parameters.json', parameters = JSON.stringify({version:1,title:'Settings',constraints:[],
    parameters:[{name:'Extra',label:'Extra',type:'number',unit:'mm',value:2,min:0,max:10}]});
  const sha = (s:string)=>createHash('sha256').update(s).digest('hex');
  await fs.writeFile(path.join(parts,'shaft.py'),script);
  await fs.writeFile(path.join(parts,sidecar),parameters);
  const frame = {origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]};
  const design_record = {version:2,engine:'Model',root:'cut',parameters:[{name:'Pitch',value:7},{name:'Extra',value:2}],
    nodes:[
      {id:'block',id_source:'auto',op:'box',frame,inputs:[],params:{width:30,depth:30,height:5},parameter_refs:{}},
      {id:'blank',id_source:'auto',op:'fillet',frame,inputs:['block'],params:{radius:2},
        parameter_refs:{radius:['Extra']},direct_parameters:{radius:'Extra'}},
      {id:'tool',id_source:'auto',label:'Inlet',op:'cylinder',frame,inputs:[],params:{radius:3.5,height:9},
        parameter_refs:{radius:['Pitch']},parameter_scales:{radius:{parameter:'Pitch',op:'divide',constant:2}}},
      {id:'placed',id_source:'auto',op:'translate',frame,inputs:['tool'],params:{x:15,y:15,z:-2},parameter_refs:{}},
      {id:'cut',id_source:'auto',op:'cut',frame,inputs:['blank','placed'],params:{},parameter_refs:{}},
    ]};
  const stock = {node:'blank',step:Buffer.from('ISO-10303-21; fixture stock').toString('base64')};
  const capture = {version:1,analysis:4,parameters:['Pitch'],heading_ids:['tool'],stock};
  const data = {id:run,source:'shaft.py',sourceHash:sha(script),source_sha256,revision,parameters:{path:sidecar,hash:sha(parameters)},
    design_record,design_status:'captured',design_capture:{...capture,control_analysis:2}};
  await jsonWrite(manifest,data);
  const release = await history.publish(shaft.id, {requestId: run, archive, primarySource: 'shaft.py', sources: ['shaft.py',sidecar]},
    new Map([[source, step]]), second.id);
  await jsonWrite(manifest, {source_sha256, revision: randomUUID()});
  async function inspect(pinned?: string) {
    if (pinned) await write([{id: 'pin', partId: shaft.partId, revision: pinned}]);
    const response = await inspectSource(pinned ? endpoint : endpoint.replace(product.id, shaft.id), pinned ? 'assembly.json' : source);
    const result = await response.json();
    assert.equal(response.status, 201, JSON.stringify(result));
    return JSON.parse(await fs.readFile(path.join(pinned ? workspace : parts, result.path), 'utf8'));
  }
  function verified({frozen,record}:Awaited<ReturnType<typeof inspect>>) {
    assert.equal(frozen,true);
    assert.equal(record.revision,revision);
    assert.equal(record.legacyCapture,undefined);
    assert.equal(record.observedAnalysis,4);
    assert.equal(record.observedControlAnalysis,2);
    assert.deepEqual(record.observedParameters,['Pitch']);
    assert.deepEqual(record.observedHeadingIds,['tool']);
    assert.deepEqual(record.observedStock,stock);
    assert.deepEqual(record.design,design_record);
  }
  const isolated=structuredClone(design_record);
  for (const node of isolated.nodes) {
    node.parameter_refs={};
    delete node.direct_parameters;
    delete node.parameter_scales;
    if (node.id===isolated.root) Object.assign(node,{untraced_parameters:['Pitch','Extra']});
  }
  function withheld({record}:Awaited<ReturnType<typeof inspect>>) {
    assert.equal(record.legacyCapture,true);
    assert.equal(record.observedAnalysis,undefined);
    assert.equal(record.observedControlAnalysis,undefined);
    assert.equal(record.observedParameters,undefined);
    assert.equal(record.observedStock,undefined);
    assert.deepEqual(record.design,isolated);
  }
  verified(await inspect());
  verified(await inspect(release.id));
  const restored = await history.restorePublication(shaft.id, release.id, release.id, randomUUID());
  const again = await history.restorePublication(shaft.id, restored.id, restored.id, randomUUID());
  const current = await inspect();
  verified(current);
  verified(await inspect(restored.id));
  await fs.writeFile(path.join(parts, source), 'changed');
  await jsonWrite(manifest, {source_sha256: createHash('sha256').update('changed').digest('hex'), revision: randomUUID()});
  const draft = await inspect();
  assert.equal(draft.step, 'changed');
  assert.equal(draft.record.issue, 'stale');
  assert.equal(draft.record.design,undefined);
  assert.equal(draft.record.observedControlAnalysis,undefined);
  assert.equal(draft.record.observedParameters,undefined);
  assert.equal(draft.record.observedStock,undefined);
  assert.deepEqual(await inspect(again.id), current);
  await fs.writeFile(path.join(parts,source),step);
  let base = again.id;
  async function publishVariant(change:object) {
    const id = randomUUID(), archive = 'builds/'+id;
    await jsonWrite(path.join(parts,archive,'studio-build-manifest.json'),{...data,id,...change});
    const next = await history.publish(shaft.id,{requestId:id,archive,primarySource:'shaft.py',sources:['shaft.py',sidecar]},
      new Map([[source,step]]),base);
    base = next.id;
    return next.id;
  }
  const explicit=await inspect(await publishVariant({design_capture:undefined}));
  assert.equal(explicit.record.legacyCapture,undefined);
  assert.equal(explicit.record.observedParameters,undefined);
  assert.deepEqual(explicit.record.design,design_record);
  for (const claim of [capture,{...capture,stock_operand_analysis:1},{...capture,control_analysis:1}]) {
    const old=await inspect(await publishVariant({design_capture:claim}));
    withheld(old);
    assert.deepEqual(old.record.observedHeadingIds,['tool']);
  }
  // The STEP still matches. A stale source or sidecar must also block the pinned component.
  for (const change of [{sourceHash:sha('other')},{parameters:{path:sidecar,hash:sha('other')}}]) {
    const stale=await inspect(await publishVariant(change));
    withheld(stale);
    assert.equal(stale.record.observedHeadingIds,undefined);
  }
  for (const invalid of [
    {design_capture:{version:1,parameters:['Pitch']}}, {design_capture:{...data.design_capture,analysis:1}},
    {design_capture:{...data.design_capture,analysis:2}},
    {design_capture:{...data.design_capture,analysis:3}},
    {design_capture:{...data.design_capture,analysis:'4'}},
    {design_capture:{...data.design_capture,analysis:5}},
    {design_capture:{...data.design_capture,parameters:['Extra']}}, {design_capture:{...data.design_capture,parameters:['Pitch','Pitch']}},
    {design_status:'failed'}, {source_sha256:sha('other')}]) {
    await publishVariant(invalid);
    const result=await inspect();
    if ('source_sha256' in invalid) assert.equal(result.record.issue,'stale');
    else withheld(result);
  }
  const latest = (await history.publications(shaft.id))[0];
  await jsonWrite(path.join(parts,latest.archive,'studio-build-manifest.json'),{...data,id:latest.requestId});
  await write([{id:'live'}]);
  const live = await inspectSource(endpoint,'assembly.json');
  assert.equal(live.status,201);
  const liveInput = JSON.parse(await fs.readFile(path.join(workspace,(await live.json()).path),'utf8'));
  assert.equal(liveInput.frozen,false);
  withheld(liveInput);

  const snapshot = path.join(history.store.projectRoot(shaft.id),'history',base+'.json');
  const shaftEndpoint = endpoint.replace(product.id,shaft.id);
  const selected = await selection(shaftEndpoint,source,'inspect');
  await fs.rename(snapshot,snapshot+'.missing');
  const missing = await fetch(shaftEndpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(selected)});
  assert.equal(missing.status,409);
  assert.match((await missing.json()).error,/重新打开导出菜单|Reopen the export menu/);
});

test('notebook capture needs the exact manifest from the frozen publication pointer', async t=>{
  const {history,parts,shaft,second,endpoint,product} = await fixture(t);
  const source = 'shaft.step', step = Buffer.from('notebook STEP'), primarySource = 'parametric/notebook.py';
  const notebook = 'notebook source', sha = (s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
  const frame = {origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]};
  const design_record = {version:2,engine:'Model',root:'block',parameters:[{name:'Pitch',value:7}],
    nodes:[{id:'block',id_source:'auto',op:'box',frame,inputs:[],params:{width:7,depth:4,height:5},
      parameter_refs:{width:['Pitch']},direct_parameters:{width:'Pitch'}}]};
  const manifest = {template:'blank',source_sha256:sha(step),notebook_sha256:sha(notebook),parameters:{Pitch:7},
    design_record,design_capture:{version:1,analysis:4,parameters:['Pitch'],control_analysis:2}};
  await fs.mkdir(path.join(parts,'parametric'),{recursive:true});
  await fs.writeFile(path.join(parts,primarySource),notebook);
  await fs.writeFile(path.join(parts,source),'second');
  let base = second.id;
  for (const match of [true,false]) {
    const requestId = randomUUID(), archive = 'parametric/exports/'+requestId;
    await jsonWrite(path.join(parts,archive,'blank.build.json'),manifest);
    const pointer = {template:'blank',source:archive+'/blank.step',manifest:match ? manifest : {...manifest,design_capture:undefined}};
    const release = await history.publish(shaft.id,{requestId,archive,primarySource,sources:[primarySource]},
      new Map([[source,step]]),base,new Map([['parametric/published.json',Buffer.from(JSON.stringify(pointer))]]));
    base = release.id;
    const response = await inspectSource(endpoint.replace(product.id,shaft.id),source);
    assert.equal(response.status,201);
    const {record} = JSON.parse(await fs.readFile(path.join(parts,(await response.json()).path),'utf8'));
    assert.deepEqual(record.observedParameters,match ? ['Pitch'] : undefined);
    assert.equal(record.observedControlAnalysis,match ? 2 : undefined);
    assert.equal(record.legacyCapture,match ? undefined : true);
    assert.deepEqual(record.design.nodes[0].direct_parameters,match ? {width:'Pitch'} : undefined);
  }
});

test('assembly summary is optional, scoped to the response and omitted on failure', async t => {
  const {endpoint,post,write,workspace} = await fixture(t);
  await write([{id:'part'}]);
  const body = await selection(endpoint,'assembly.json','assembly');
  const counts = {localSegments:2,localSegmentOccurrences:1,manualBoreOccurrences:1,reportedUnboundParameters:0};
  const group = {file:'Foot.CATPart',paths:['mount/foot'],holes:['Near','Far']};
  const link = {name:'Port',root:'Bore_001'};
  const part = {file:group.file,paths:group.paths,parameters:[link]};
  const summary = {...counts,localBoreGroups:[group],parameterGroups:[part]};
  const response = await post({...body,parameters:{summary}});
  assert.equal(response.status,201);
  const result = await response.json();
  assert.deepEqual(result.assemblySummary,summary);
  const mixed = {...counts,localSegments:0,localSegmentOccurrences:0,reportedUnboundParameters:1,parameterGroups:[
    {...part,method:'control-net',surfaceEdit:'plugin-rebuild',parameters:[{name:'Lift',root:'Net_001'}]},
    {file:'Base.CATPart',method:'solid-copy',paths:['base'],parameters:[],unboundParameters:['Lift']}]};
  const mapped = await post({...body,parameters:{summary:mixed}});
  assert.deepEqual((await mapped.json()).assemblySummary,mixed);
  for (const extra of [{...part,method:3,file:'Other.CATPart',paths:['other']},
    {...part,file:'Other.CATPart'}, {...part,paths:['other']}]) {
    const fallback = await post({...body,parameters:{summary:{...summary,parameterGroups:[part,extra]}}});
    assert.deepEqual((await fallback.json()).assemblySummary,{...counts,localBoreGroups:[group],parameterGroupsOmitted:true});
  }
  for (const bad of [{name:'Port'}, {...link,root:'长'.repeat(520)}]) {
    const fallback = await post({...body,parameters:{summary:{...summary,parameterGroups:[{...part,parameters:[bad]}]}}});
    assert.deepEqual((await fallback.json()).assemblySummary,{...counts,localBoreGroups:[group],parameterGroupsOmitted:true});
  }
  const omitted = {...counts,localSegments:0,localSegmentOccurrences:0,parameterGroupsOmitted:true};
  const noHoles = await post({...body,parameters:{summary:omitted}});
  assert.deepEqual((await noHoles.json()).assemblySummary,omitted);
  for (const invalid of [{...group,paths:[]},{...group,holes:['Near',3]},{...group,sourceId:'internal'},{...group,file:1}]) {
    const fallback = await post({...body,parameters:{summary:{...counts,localBoreGroups:[invalid]}}});
    assert.deepEqual((await fallback.json()).assemblySummary,counts);
  }
  assert.equal(result.reconstructedBores,undefined);
  assert.deepEqual(await fs.readdir(path.dirname(path.join(workspace,result.path))),[result.name]);
  for (const parameters of [{},{summary:{...summary,manualBoreOccurrences:-1}},{summary:{...summary,localSegments:0}}]) {
    const next = await post({...body,parameters});
    assert.equal(next.status,201);
    assert.equal((await next.json()).assemblySummary,undefined);
  }
  const failed = await post({...body,parameters:{summary,fail:true}});
  assert.equal(failed.status,422);
  assert.equal((await failed.json()).assemblySummary,undefined);
});

test('assembly ZIP action resolves both frozen revisions and the live workspace from a child part', async t => {
  const {history, workspace, product, shaft, first, second, endpoint, post, write} = await fixture(t);
  await write([{id: 'old', partId: shaft.partId, revision: first.id}, {id: 'latest', partId: shaft.partId, revision: second.id},
    {id: 'live'}, {id: 'base', part: 'default', path: 'base.step'}]);
  for (const action of ['assembly', 'assembly-geometry']) {
    const response = await post(await selection(endpoint,'assembly.json',action));
    const result = await response.json();
    assert.equal(response.status, 201, JSON.stringify(result));
    assert.equal(result.name, 'assembly.zip');
    assert.match(result.path, /^exports\/zip\/\d+\/assembly\.zip$/);
    const bytes = await fs.readFile(path.join(workspace, result.path));
    const files = unzipSync(bytes);
    for (const [id, value, archive, frozen] of [
      ['old', 'first', first.archive, true], ['latest', 'second', second.archive, true], ['live', 'draft', second.archive, false],
    ] as const) {
      assert.equal(strFromU8(files[id + '.step']), value);
      assert.deepEqual(JSON.parse(strFromU8(files[id + '.txt'])), {source: 'shaft.step', action, archive, frozen});
      assert.deepEqual(JSON.parse(strFromU8(files[id + '.json'])), {name: id === 'old' ? 'first' : 'second'});
    }
    assert.equal(strFromU8(files['base.step']), 'root base');
    assert.deepEqual(JSON.parse(strFromU8(files['base.txt'])), {source: 'base.step', action, frozen: false});
    const [revision] = await history.list(product.id);
    assert.equal(revision.kind, 'after-save');
    assert.deepEqual(await history.file(product.id, revision.id, result.path), bytes);
    const copy = await post({path: result.path}, '/save-copy');
    assert.equal(copy.status, 200);
    assert.deepEqual(await copy.json(), {path: 'assembly.zip'});
  }
});

test('incomplete, replaced, unpublished and out-of-format pins cannot fall through to live files or create exports', async t => {
  const {history, workspace, product, shaft, first, endpoint, post, write} = await fixture(t);
  const snapshot = await history.snapshot(shaft.id, 'not a publication');
  const pin = {partId: shaft.partId, revision: first.id};
  const before = await history.list(product.id);
  for (const [binding, status] of [
    [{partId: shaft.partId}, 422], [{revision: first.id}, 422],
    [{...pin, partId: product.partId}, 409], [{...pin, revision: snapshot.id}, 409],
    [{...pin, path: 'private.step'}, 409], [{...pin, path: 'shaft.stl'}, 422],
  ] as const) {
    await write([{id: 'valid'}, {id: 'invalid', ...binding}]);
    // A missing revision fails while resolving live leaves, before a menu token exists.
    const body = 'revision' in binding ? await selection(endpoint,'assembly.json','assembly') : {path:'assembly.json',action:'assembly'};
    const response = await post(body);
    const {error} = await response.json();
    assert.equal(response.status, status, error);
    assert.doesNotMatch(error,/重新打开导出菜单|Reopen the export menu/);
  }
  await assert.rejects(fs.access(path.join(workspace, 'exports')), {code: 'ENOENT'});
  assert.deepEqual(await history.list(product.id), before);
});
